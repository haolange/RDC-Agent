/**
 * ShellTool — spawn a fresh interpreter for each call and persist only cwd.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { processSupervisor, type ProcessExitReason } from '../../../runtime/ProcessSupervisor';
import { shellResolver, type ShellKind } from '../../../runtime/ShellResolver';
import { describeResolvedShell, resolveConfiguredShell } from '../../../tools/resolveConfiguredShell';
import { sessionContextStore } from '../../../sessions/store/sessionStores';
import { SHELL_DEFAULT_TIMEOUT_MS, SHELL_MAX_OUTPUT_BYTES, SHELL_MAX_TIMEOUT_MS } from '../../../runtime/toolLimits';
import { requireMutationWorkspaceRoot, truncateOutput } from '../../../runtime/toolFiles';
import { processFailureCode, toolFailure } from '../../../runtime/toolFailure';
import {
  buildAgentShellEnv,
  createShellTrailerMarker,
  isPathInsideRoot,
  parseShellTrailer,
  wrapShellCommand,
} from './shellTrailer';
import type { AgentTool, AgentToolResult } from '../../agent/AgentTool';

const shellInput = z.object({ command: z.string().regex(/\S/), timeout: z.number().finite().optional() }).strict();
type ShellParams = z.infer<typeof shellInput>;

interface ShellDetails {
  command: string;
  reason: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  truncated: boolean;
  cwd: string;
}

function validateShellInput(params: ShellParams): void {
  if (!shellInput.safeParse(params).success)
    throw new AppError('SHELL_INPUT', 'provide a nonempty command and optional timeout.');
}

const sessionShellLocks = new Map<string, Promise<unknown>>();

function withSessionShellLock<T>(sessionId: string | null, work: () => Promise<T>): Promise<T> {
  if (!sessionId) return work();
  const previous = sessionShellLocks.get(sessionId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  const tail = run.then(
    () => {
      if (sessionShellLocks.get(sessionId) === tail) sessionShellLocks.delete(sessionId);
    },
    () => {
      if (sessionShellLocks.get(sessionId) === tail) sessionShellLocks.delete(sessionId);
    },
  );
  sessionShellLocks.set(sessionId, tail);
  return run;
}

function resolvePersistedCwd(sessionId: string | null, projectRoot: string): string {
  if (!sessionId) return projectRoot;
  const persisted = sessionContextStore.readSessionShellCwd(sessionId);
  if (!persisted) return projectRoot;
  if (!isPathInsideRoot(persisted, projectRoot)) {
    persistCwd(sessionId, projectRoot);
    return projectRoot;
  }
  return persisted;
}

function persistCwd(sessionId: string | null, cwd: string): void {
  if (!sessionId) return;
  try {
    sessionContextStore.writeSessionShellCwd(sessionId, cwd);
  } catch {
    /* session may have been removed mid-turn */
  }
}

function resolveReportedExitCode(trailerExit: number | undefined, processCode: number | null): number | null {
  if (typeof trailerExit === 'number' && typeof processCode === 'number' && trailerExit !== processCode) {
    if (trailerExit !== 0) return trailerExit;
    if (processCode !== 0) return processCode;
  }
  if (typeof trailerExit === 'number') return trailerExit;
  return processCode;
}

export const shellTool: AgentTool<ShellParams, ShellDetails> = {
  name: 'shell',
  label: '终端命令',
  get description() {
    try {
      return describeResolvedShell(resolveConfiguredShell());
    } catch (error) {
      return error instanceof Error ? error.message : 'SHELL_UNAVAILABLE: No usable shell executable was found.';
    }
  },
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        pattern: '\\S',
        description: 'The shell command to execute in the current session working directory',
      },
      timeout: {
        type: 'number',
        description: `Timeout in milliseconds (default: ${SHELL_DEFAULT_TIMEOUT_MS}, max: ${SHELL_MAX_TIMEOUT_MS})`,
      },
    },
    additionalProperties: false,
    required: ['command'],
  },
  spec: {
    isReadOnly: false,
    concurrency: 'exclusive',
    isDestructive: true,
    sideEffect: 'process',
    category: 'system',
    requiresApproval: true,
    shellCommand: 'command',
  },
  permissionHint: 'mutation',
  validateArgs: validateShellInput,

  async execute(_toolCallId, params, signal, onUpdate, context) {
    validateShellInput(params);
    return withSessionShellLock(context?.sessionId ?? null, () =>
      executeShellCommand(params, signal, onUpdate, context),
    );
  },
};

async function executeShellCommand(
  params: ShellParams,
  signal: AbortSignal | undefined,
  onUpdate: Parameters<typeof shellTool.execute>[3],
  context: Parameters<typeof shellTool.execute>[4],
): Promise<AgentToolResult<ShellDetails>> {
  const command = params.command;
  const timeoutMs = Math.max(
    1,
    Math.min(
      SHELL_MAX_TIMEOUT_MS,
      Math.floor(Number.isFinite(params.timeout) ? Number(params.timeout) : SHELL_DEFAULT_TIMEOUT_MS),
    ),
  );
  const projectRoot = requireMutationWorkspaceRoot(context);
  const sessionId = context?.sessionId ?? null;
  const spawnCwd = resolvePersistedCwd(sessionId, projectRoot);
  const startedAt = Date.now();
  const shell = resolveConfiguredShell();
  const marker = createShellTrailerMarker();
  const tempDir = isPosixShellKind(shell.kind) ? await mkdtemp(path.join(os.tmpdir(), 'agent-shell-')) : null;
  try {
    const scriptPath = tempDir ? path.join(tempDir, 'command.sh') : undefined;
    if (scriptPath) {
      await writeFile(scriptPath, `${command}\n`, 'utf8');
    }
    const wrapped = wrapShellCommand(command, shell.kind, marker, {
      scriptPath,
      spawnCwd,
    });
    const shellArgs = shellResolver.buildNonInteractiveArgs(shell.kind, wrapped);

    let outputCapped = false;
    let stdout = '';
    let stderr = '';

    const supervised = processSupervisor.spawn('agent-shell', shell.executable, shellArgs, {
      cwd: spawnCwd,
      env: buildAgentShellEnv(),
      windowsHide: true,
      timeoutMs,
      abortSignal: signal,
      ringBufferBytes: SHELL_MAX_OUTPUT_BYTES * 2,
    });

    const appendBounded = (current: string, chunk: Buffer | string): string => {
      if (outputCapped) return current;
      const next = current + decodeChunk(chunk);
      if (Buffer.byteLength(next, 'utf8') <= SHELL_MAX_OUTPUT_BYTES * 2) {
        return next;
      }
      outputCapped = true;
      return truncateOutput(next, SHELL_MAX_OUTPUT_BYTES * 2);
    };

    const emitUpdate = (): void => {
      if (!onUpdate) return;
      const parsed = parseShellTrailer(combineOutput(stdout, stderr), marker);
      onUpdate({
        content: [{ type: 'text', text: truncateOutput(parsed.body, SHELL_MAX_OUTPUT_BYTES) }],
      });
    };

    supervised.child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, chunk);
      emitUpdate();
    });
    supervised.child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, chunk);
      emitUpdate();
    });

    const info = await supervised.join(timeoutMs);
    stdout = supervised.stdout.toString() || stdout;
    stderr = supervised.stderr.toString() || stderr;

    if (info.reason === 'unconfirmed_orphan' || info.reason === 'spawn_failed') {
      const suffix =
        info.reason === 'unconfirmed_orphan'
          ? '\n[orphan] process termination was not confirmed.'
          : `\n[spawn error] ${info.error?.message ?? 'spawn failed'}`;
      const text = combineOutput(stdout, stderr) + suffix;
      return errorResult(command, info.reason, text, startedAt, spawnCwd, null);
    }

    const parsed = parseShellTrailer(combineOutput(stdout, stderr), marker);
    let body = parsed.body;
    if (info.reason === 'timeout') body += `\n[timeout] command exceeded ${timeoutMs}ms`;
    if (info.reason === 'abort') body += '\n[aborted]';

    let cwd = spawnCwd;
    const diagnostics: string[] = [];
    if (!parsed.trailer) {
      diagnostics.push('[shell] trailer missing; working directory was not updated.');
    } else if (parsed.trailer.provider && parsed.trailer.provider !== 'FileSystem') {
      diagnostics.push(
        `[shell] cwd provider ${parsed.trailer.provider} is not FileSystem; working directory was not updated.`,
      );
    } else if (parsed.trailer.cwd && !isPathInsideRoot(parsed.trailer.cwd, projectRoot)) {
      diagnostics.push(`[shell] cwd left the project root (${parsed.trailer.cwd}); working directory was not updated.`);
    } else if (parsed.trailer.cwd) {
      cwd = parsed.trailer.cwd;
      persistCwd(sessionId, cwd);
    }

    if (diagnostics.length > 0) {
      body = body ? `${body}\n${diagnostics.join('\n')}` : diagnostics.join('\n');
    }

    const exitCode = resolveReportedExitCode(parsed.trailer?.exit, info.code);
    const failed = info.reason !== 'exit' || exitCode !== 0 || diagnostics.length > 0;
    const truncated = Buffer.byteLength(body, 'utf8') > SHELL_MAX_OUTPUT_BYTES || outputCapped;
    const text = truncateOutput(body, SHELL_MAX_OUTPUT_BYTES);
    const details: ShellDetails = {
      command,
      reason: info.reason,
      exitCode,
      signal: info.signal,
      durationMs: Date.now() - startedAt,
      truncated,
      cwd,
    };
    return failed
      ? toolFailure(processFailureCode(info.reason, 'SHELL_COMMAND_FAILED'), text, details)
      : { content: [{ type: 'text', text }], details };
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function isPosixShellKind(kind: ShellKind): boolean {
  return kind === 'zsh' || kind === 'bash' || kind === 'sh';
}

function decodeChunk(chunk: Buffer | string): string {
  return typeof chunk === 'string' ? chunk : chunk.toString('utf8');
}

function combineOutput(stdout: string, stderr: string): string {
  if (!stderr) return stdout;
  if (!stdout) return stderr;
  return `${stdout}\n${stderr}`;
}

function errorResult(
  command: string,
  reason: ProcessExitReason,
  text: string,
  startedAt: number,
  cwd: string,
  exitCode: number | null,
): AgentToolResult<ShellDetails> {
  const details: ShellDetails = {
    command,
    reason,
    exitCode,
    signal: null,
    durationMs: Date.now() - startedAt,
    truncated: Buffer.byteLength(text, 'utf8') > SHELL_MAX_OUTPUT_BYTES,
    cwd,
  };
  return toolFailure(
    processFailureCode(reason, 'SHELL_COMMAND_FAILED'),
    truncateOutput(text, SHELL_MAX_OUTPUT_BYTES),
    details,
  );
}
