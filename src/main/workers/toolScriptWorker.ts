/**
 * The tool_script sandbox: one QuickJS VM in its own thread, for one script. The VM has the standard ECMAScript
 * built-ins plus `tools.call` and `print`; it reaches nothing else. Calls go to the host, which runs them.
 */

import { parentPort } from 'node:worker_threads';
import releaseVariant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';
import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';
import type {
  HostMessage,
  ToolScriptFailureCode,
  WorkerMessage,
} from '../agent-runtime/tools/script/toolScriptProtocol';

const SCRIPT_FILE = 'script.js';
const STACK_BYTES = 512 * 1024;
const WASM_PAGE_BYTES = 64 * 1024;
/** What the module's static data and stack need before the first script value; the build declares this minimum. */
const INITIAL_PAGES = 256;

/** Runs inside the VM. Returns the serializer of the script's return value. */
const BOOTSTRAP = `(function (emit, send) {
  const { stringify, parse } = JSON;
  const text = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.name + ': ' + value.message;
    try {
      const json = stringify(value);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  };
  globalThis.print = (...values) => emit(values.map(text).join(' '));
  globalThis.tools = Object.freeze({
    call: async (toolId, args) => {
      const site = new Error();
      const reply = parse(await send(String(toolId), stringify(args === undefined ? {} : args)));
      if (reply.ok) return reply.value;
      const error = new Error(reply.message);
      error.code = reply.code;
      error.stack = site.stack;
      throw error;
    },
  });
  // Compact, because the model pays for every space; a list of records keeps one record per line.
  const isRecord = (item) => item !== null && typeof item === 'object';
  return (value) =>
    Array.isArray(value) && value.some(isRecord)
      ? '[' + value.map((item) => stringify(item) ?? 'null').join(',\\n') + ']'
      : stringify(value);
})`;

type RunMessage = Extract<HostMessage, { type: 'run' }>;

interface Failure {
  code: ToolScriptFailureCode;
  message: string;
  line?: number;
}

if (!parentPort) throw new Error('tool_script worker requires a parent port.');
const port = parentPort;
const post = (message: WorkerMessage) => port.postMessage(message);
// The CommonJS build exports the variant as `default`; a bundler may already have unwrapped it.
const variant = ('default' in releaseVariant ? releaseVariant.default : releaseVariant) as typeof releaseVariant;

class Sandbox {
  private usedMs = 0;
  private enteredAt: number | null = null;
  private calls = 0;
  private refusedCalls = 0;
  private outputBytes = 0;
  private outputExceeded = false;
  private settled = false;
  private readonly waiting = new Map<number, QuickJSDeferredPromise>();
  private main: QuickJSHandle | null = null;
  private serialize: QuickJSHandle | null = null;

  // Spelled out: parameter properties do not survive type stripping.
  private readonly vm: QuickJSContext;
  private readonly memory: WebAssembly.Memory;
  private readonly limits: RunMessage;

  private constructor(vm: QuickJSContext, memory: WebAssembly.Memory, limits: RunMessage) {
    this.vm = vm;
    this.memory = memory;
    this.limits = limits;
  }

  static async create(limits: RunMessage): Promise<Sandbox> {
    // QuickJS's own memory limit does not add up allocations in this build; the module's memory cannot grow past its own.
    const memory = new WebAssembly.Memory({
      initial: INITIAL_PAGES,
      maximum: Math.floor(limits.memoryBytes / WASM_PAGE_BYTES),
    });
    const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: memory }));
    const runtime = quickjs.newRuntime();
    runtime.setMaxStackSize(STACK_BYTES);
    const sandbox = new Sandbox(runtime.newContext(), memory, limits);
    runtime.setInterruptHandler(() => sandbox.overBudget());
    return sandbox;
  }

  private overBudget(): boolean {
    const running = this.enteredAt === null ? 0 : performance.now() - this.enteredAt;
    return this.usedMs + running >= this.limits.cpuMs;
  }

  /** Every entry into the VM is measured; only this time counts against the CPU limit. */
  private execute(step: () => void): void {
    if (this.settled) return;
    this.enteredAt = performance.now();
    post({ type: 'enter' });
    try {
      step();
    } catch (error) {
      // The VM could not even hand out a value: it is out of memory.
      this.fail({ code: 'TOOL_SCRIPT_MEMORY_LIMIT', message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.usedMs += performance.now() - this.enteredAt;
      this.enteredAt = null;
      post({ type: 'leave', usedMs: this.usedMs });
    }
  }

  start(code: string): void {
    this.execute(() => {
      this.install();
      const wrapped = `(async () => {\n${code}\n})()`;
      const result = this.vm.evalCode(wrapped, SCRIPT_FILE, { type: 'global' });
      if (result.error) return this.failWith(result.error);
      this.main = result.value;
      this.advance();
    });
  }

  settle(id: number, reply: string): void {
    const deferred = this.waiting.get(id);
    if (!deferred) return;
    this.execute(() => {
      this.waiting.delete(id);
      const value = this.vm.newString(reply);
      deferred.resolve(value);
      value.dispose();
      this.advance();
    });
  }

  private install(): void {
    const { vm } = this;
    const emit = vm.newFunction('emit', (textHandle) => {
      const text = vm.getString(textHandle);
      const bytes = Buffer.byteLength(text, 'utf8') + 1;
      if (this.outputBytes + bytes > this.limits.maxOutputBytes) {
        this.outputExceeded = true;
        return { error: vm.newError(`printed output exceeds ${this.limits.maxOutputBytes} bytes`) };
      }
      this.outputBytes += bytes;
      post({ type: 'print', text });
      return undefined;
    });
    const send = vm.newFunction('send', (toolId, argsJson) => this.send(vm.getString(toolId), vm.getString(argsJson)));
    const bootstrap = vm.unwrapResult(vm.evalCode(BOOTSTRAP, 'bootstrap.js'));
    this.serialize = vm.unwrapResult(vm.callFunction(bootstrap, vm.undefined, emit, send));
    bootstrap.dispose();
    emit.dispose();
    send.dispose();
  }

  private send(toolId: string, argsJson: string): QuickJSHandle {
    const deferred = this.vm.newPromise();
    if (this.calls >= this.limits.maxCalls) {
      this.refusedCalls += 1;
      const reply = this.vm.newString(
        JSON.stringify({
          ok: false,
          code: 'TOOL_SCRIPT_CALL_LIMIT',
          message: `a script may make at most ${this.limits.maxCalls} tool calls`,
        }),
      );
      deferred.resolve(reply);
      reply.dispose();
    } else {
      const id = ++this.calls;
      this.waiting.set(id, deferred);
      post({ type: 'call', id, toolId, argsJson });
    }
    return deferred.handle;
  }

  /** Runs the VM's pending jobs, then reports the script once its promise has settled. */
  private advance(): void {
    const jobs = this.vm.runtime.executePendingJobs();
    if (jobs.error) return this.failWith(jobs.error);
    if (this.overBudget()) return this.failCpu();
    const state = this.vm.getPromiseState(this.main!);
    if (state.type === 'pending') {
      if (this.waiting.size === 0)
        this.fail({ code: 'TOOL_SCRIPT_ERROR', message: 'the script awaits a promise that nothing will settle' });
      return;
    }
    if (state.type === 'rejected') return this.failWith(state.error);
    const serialized = this.vm.callFunction(this.serialize!, this.vm.undefined, state.value);
    if (serialized.error) return this.failWith(serialized.error);
    const returnJson = this.vm.typeof(serialized.value) === 'string' ? this.vm.getString(serialized.value) : undefined;
    if (returnJson && this.outputBytes + Buffer.byteLength(returnJson, 'utf8') > this.limits.maxOutputBytes)
      return this.fail({
        code: 'TOOL_SCRIPT_OUTPUT_LIMIT',
        message: `printed output plus the return value exceeds ${this.limits.maxOutputBytes} bytes`,
      });
    this.settled = true;
    post({ type: 'done', returnJson, refusedCalls: this.refusedCalls });
  }

  private failCpu(): void {
    this.fail({
      code: 'TOOL_SCRIPT_CPU_LIMIT',
      message: `the script executed for more than ${this.limits.cpuMs} ms`,
    });
  }

  private failWith(errorHandle: QuickJSHandle): void {
    if (this.overBudget()) return this.failCpu();
    const dumped: unknown = this.vm.dump(errorHandle);
    // With no memory left for an error object, QuickJS throws null; a script may throw it too.
    if (dumped === null && this.memoryExhausted())
      return this.fail({ code: 'TOOL_SCRIPT_MEMORY_LIMIT', message: 'out of memory' });
    const thrown = typeof dumped === 'object' && dumped !== null ? dumped : { message: String(dumped) };
    const record = thrown as Record<string, unknown>;
    const message = typeof record.message === 'string' ? record.message : JSON.stringify(dumped);
    const stackLine = /script\.js:(\d+)/.exec(typeof record.stack === 'string' ? record.stack : '')?.[1];
    // The wrapper puts one line above the model's code.
    const line = stackLine && Number(stackLine) > 1 ? Number(stackLine) - 1 : undefined;
    const code = this.failureCode(record.code, message);
    const name = typeof record.name === 'string' && record.name !== 'Error' ? `${record.name}: ` : '';
    const nested = code === 'TOOL_SCRIPT_ERROR' && typeof record.code === 'string' ? `${record.code}: ` : '';
    this.fail({ code, message: `${nested}${name}${message}`, line });
  }

  /** The memory grows in steps of at least a twentieth, so growth is refused somewhat below the limit. */
  private memoryExhausted(): boolean {
    return this.memory.buffer.byteLength > this.limits.memoryBytes * 0.9;
  }

  private failureCode(thrown: unknown, message: string): ToolScriptFailureCode {
    if (message === 'out of memory') return 'TOOL_SCRIPT_MEMORY_LIMIT';
    if (this.outputExceeded && message.startsWith('printed output exceeds')) return 'TOOL_SCRIPT_OUTPUT_LIMIT';
    if (thrown === 'TOOL_SCRIPT_CALL_LIMIT' && this.refusedCalls > 0) return 'TOOL_SCRIPT_CALL_LIMIT';
    if (thrown === 'TOOL_SCRIPT_RESULT_TOO_LARGE') return 'TOOL_SCRIPT_RESULT_TOO_LARGE';
    return 'TOOL_SCRIPT_ERROR';
  }

  private fail(failure: Failure): void {
    if (this.settled) return;
    this.settled = true;
    post({ type: 'failed', ...failure, refusedCalls: this.refusedCalls });
  }
}

let sandbox: Sandbox | null = null;
port.on('message', (message: HostMessage) => {
  if (message.type === 'settle') return sandbox?.settle(message.id, message.reply);
  void Sandbox.create(message).then((created) => {
    sandbox = created;
    created.start(message.code);
  });
});
post({ type: 'ready' });
