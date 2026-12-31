/**
 * The host side of one tool_script run: a fresh sandbox worker, the script's tool calls run with a bounded number in
 * flight, and the outcome once the script has ended and every call it started has settled.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { lifecycleLedger } from '../../../runtime/LifecycleLedger';
import { TOOL_SCRIPT_LIMITS } from '../../../runtime/toolLimits';
import { WorkerMessageSchema, type HostMessage, type ToolScriptFailureCode } from './toolScriptProtocol';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { NestedToolOutcome } from '../../agent/AgentTool';

const WORKER_STARTUP_TIMEOUT_MS = 15_000;
/** How long past the VM's own CPU limit the host waits before it kills a worker that did not interrupt itself. */
const BACKSTOP_GRACE_MS = 2_000;
const WORKER_OLD_GENERATION_MB = 256;

const ScriptArgumentsSchema = z.record(z.string(), z.unknown());

export type ToolScriptLimits = { [K in keyof typeof TOOL_SCRIPT_LIMITS]: number };

export interface ToolScriptFailure {
  code: ToolScriptFailureCode | Extract<ErrorCode, 'TOOL_CANCELLED'>;
  message: string;
  line?: number;
}

export interface ToolScriptOutcome {
  printed: string[];
  /** The return value as JSON; absent when the script returned nothing. */
  returnJson?: string;
  failure?: ToolScriptFailure;
  calls: number;
  failedCalls: number;
  /** Tools whose calls were still running when the script ended; they were awaited before this outcome. */
  pendingAtEnd: string[];
  elapsedMs: number;
}

export interface ToolScriptRun {
  code: string;
  signal?: AbortSignal;
  /** Runs one nested call; `sequence` numbers the script's calls from 1. */
  call: (toolId: string, args: Record<string, unknown>, sequence: number) => Promise<NestedToolOutcome>;
  limits?: Partial<ToolScriptLimits>;
}

type Reply = NestedToolOutcome;

class ScriptHost {
  private readonly printed: string[] = [];
  private readonly inFlight = new Map<number, { toolId: string; done: Promise<void> }>();
  private readonly queue: Array<() => void> = [];
  private readonly startedAt = Date.now();
  private running = 0;
  private calls = 0;
  private failedCalls = 0;
  private usedMs = 0;
  private ended = false;
  /** A script that failed or was cancelled starts none of the calls it still has queued. */
  private failed = false;
  private backstop: NodeJS.Timeout | undefined;
  private startup: NodeJS.Timeout | undefined;
  private readonly abort = () => void this.end({ failure: cancelled() });

  constructor(
    private readonly run: ToolScriptRun,
    private readonly limits: ToolScriptLimits,
    private readonly worker: Worker,
    private readonly resolve: (outcome: ToolScriptOutcome) => void,
  ) {
    this.startup = setTimeout(
      () => void this.end({ failure: runtimeFailure('the sandbox did not start') }),
      WORKER_STARTUP_TIMEOUT_MS,
    );
    run.signal?.addEventListener('abort', this.abort, { once: true });
    worker.on('message', (raw: unknown) => this.receive(raw));
    worker.once('error', (error) => this.crashed(error.message));
    worker.once('exit', (exitCode) => this.crashed(`the sandbox worker exited with code ${exitCode}`));
  }

  private send(message: HostMessage): void {
    this.worker.postMessage(message);
  }

  private receive(raw: unknown): void {
    if (this.ended) return;
    const parsed = WorkerMessageSchema.safeParse(raw);
    if (!parsed.success) return void this.end({ failure: runtimeFailure('the sandbox sent an invalid message') });
    const message = parsed.data;
    switch (message.type) {
      case 'ready': {
        clearTimeout(this.startup);
        const { memoryBytes, cpuMs, maxCalls, maxOutputBytes } = this.limits;
        return this.send({ type: 'run', code: this.run.code, memoryBytes, cpuMs, maxCalls, maxOutputBytes });
      }
      case 'enter':
        clearTimeout(this.backstop);
        this.backstop = setTimeout(
          () =>
            void this.end({
              failure: {
                code: 'TOOL_SCRIPT_CPU_LIMIT',
                message: `the script executed for more than ${this.limits.cpuMs} ms`,
              },
            }),
          Math.max(0, this.limits.cpuMs - this.usedMs) + BACKSTOP_GRACE_MS,
        );
        return;
      case 'leave':
        clearTimeout(this.backstop);
        this.usedMs = message.usedMs;
        return;
      case 'print':
        this.printed.push(message.text);
        return;
      case 'call':
        return this.start(message.id, message.toolId, message.argsJson);
      case 'done':
        this.failedCalls += message.refusedCalls;
        return void this.end({ returnJson: message.returnJson });
      case 'failed':
        this.failedCalls += message.refusedCalls;
        return void this.end({ failure: { code: message.code, message: message.message, line: message.line } });
    }
  }

  private start(id: number, toolId: string, argsJson: string): void {
    this.calls += 1;
    const done = this.slot()
      .then(() => this.invoke(id, toolId, argsJson))
      .then((reply) => {
        this.inFlight.delete(id);
        this.release();
        this.answer(id, reply);
      });
    this.inFlight.set(id, { toolId, done });
  }

  private async invoke(sequence: number, toolId: string, argsJson: string): Promise<Reply> {
    if (this.failed || this.run.signal?.aborted)
      return { ok: false, code: 'TOOL_CANCELLED', message: 'Tool call cancelled before execution.' };
    try {
      const args = ScriptArgumentsSchema.safeParse(JSON.parse(argsJson));
      if (!args.success)
        return { ok: false, code: 'TOOL_ARGUMENTS_INVALID', message: 'tool arguments must be an object.' };
      return await this.run.call(toolId, args.data, sequence);
    } catch (error) {
      return {
        ok: false,
        code: 'TOOL_EXECUTION_FAILED',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private answer(id: number, reply: Reply): void {
    let payload = JSON.stringify(reply);
    let ok = reply.ok;
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (ok && bytes > this.limits.maxResultBytes) {
      ok = false;
      payload = JSON.stringify({
        ok,
        code: 'TOOL_SCRIPT_RESULT_TOO_LARGE',
        message: `the result is ${bytes} bytes; a script receives at most ${this.limits.maxResultBytes}. Narrow the call.`,
      });
    }
    if (!ok) this.failedCalls += 1;
    if (!this.ended) this.send({ type: 'settle', id, reply: payload });
  }

  private slot(): Promise<void> {
    if (this.running < this.limits.maxInFlight) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.running -= 1;
  }

  private crashed(message: string): void {
    if (this.ended) return;
    lifecycleLedger.record({
      kind: 'worker_thread_exited',
      worker: 'tool-script',
      reason: 'error',
      message: message.slice(0, 500),
    });
    const memory = /out of memory|memory access|allocation failed|ERR_WORKER_OUT_OF_MEMORY/iu.test(message);
    void this.end({
      failure: memory ? { code: 'TOOL_SCRIPT_MEMORY_LIMIT', message } : runtimeFailure(message),
    });
  }

  /** The sandbox stops at once. Running calls are never abandoned: they restore what they changed before the outcome. */
  private async end(result: Pick<ToolScriptOutcome, 'returnJson' | 'failure'>): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.failed = result.failure !== undefined;
    clearTimeout(this.startup);
    clearTimeout(this.backstop);
    this.run.signal?.removeEventListener('abort', this.abort);
    await this.worker.terminate();
    const pendingAtEnd = [...this.inFlight.values()].map((entry) => entry.toolId);
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight.values()].map((entry) => entry.done));
    this.resolve({
      printed: this.printed,
      ...(this.run.signal?.aborted ? { failure: cancelled() } : result),
      calls: this.calls,
      failedCalls: this.failedCalls,
      pendingAtEnd,
      elapsedMs: Date.now() - this.startedAt,
    });
  }
}

const cancelled = (): ToolScriptFailure => ({ code: 'TOOL_CANCELLED', message: 'The script was cancelled.' });
const runtimeFailure = (message: string): ToolScriptFailure => ({ code: 'TOOL_SCRIPT_RUNTIME_FAILED', message });

/** The bundle ships the compiled worker beside this module; from source, Node strips the worker's types. */
function createWorker(): Worker {
  const bundled = path.join(__dirname, 'toolScriptWorker.js');
  const fromBundle = fs.existsSync(bundled);
  return new Worker(fromBundle ? bundled : path.resolve(__dirname, '../../../workers/toolScriptWorker.ts'), {
    execArgv: fromBundle ? [] : ['--experimental-strip-types'],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: WORKER_OLD_GENERATION_MB },
  });
}

export function runToolScript(run: ToolScriptRun): Promise<ToolScriptOutcome> {
  if (run.signal?.aborted)
    return Promise.resolve({
      printed: [],
      failure: cancelled(),
      calls: 0,
      failedCalls: 0,
      pendingAtEnd: [],
      elapsedMs: 0,
    });
  return new Promise((resolve) => {
    new ScriptHost(run, { ...TOOL_SCRIPT_LIMITS, ...run.limits }, createWorker(), resolve);
  });
}
