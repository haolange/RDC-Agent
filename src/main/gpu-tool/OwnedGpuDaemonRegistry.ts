import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { appPathService } from '../runtime/AppPathService';
import { runtimeLogService } from '../runtime/RuntimeLogService';
import { settingsService } from '../settings/settings-core/SettingsService';
import {
  probeProcess,
  readProcessCommandLine,
  terminateProcessTree,
  type ProcessIdentity,
  type ProcessLiveness,
  type ProcessTermination,
} from '../platform/process';
import { parseJsonWith, readValidatedSync, writeFileAtomicSync } from '../runtime/atomicFile';
import { installationRootOfPython, resolveGpuInstallation } from './GpuInstallationService';
import { parseGpuNativeResult } from './GpuNativeProtocol';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import { GPU_INTERMEDIATE_ROOT_ENV, withGpuHostRuntimeEnv } from './withGpuHostRuntimeEnv';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type { GpuRecoveryClassification } from './GpuRecoveryClassification';

export const APP_GPU_CONTEXT_ID = /^gpu-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REGISTRY_FILE = 'owned-gpu-daemons.json';

/** Births are the GPU Tool daemon state tokens; an empty birth was not recorded. */
export interface OwnedGpuDaemonRecord {
  contextId: string;
  command: string;
  intermediateRoot: string;
  ownerPid: number;
  ownerBirth: string;
  daemonPid: number;
  daemonBirth: string;
  workerPid: number;
  workerBirth: string;
  startedAt: number;
}

export interface OwnedGpuDaemonHarvestFailure {
  contextId: string;
  error: string;
}

export interface OwnedGpuDaemonHarvestResult {
  released: string[];
  failed: OwnedGpuDaemonHarvestFailure[];
  /** Daemon state on disk with no ownership record. No receipt proves it is ours, so it is left running. */
  unconfirmed: string[];
}

export interface OwnedGpuDaemonStoreOptions {
  registryPath?: string;
  intermediateRoot?: string;
}

interface RegistryDocument {
  records: Record<string, OwnedGpuDaemonRecord>;
}

const pid = z.number().int().nonnegative();
const RegistryDocumentSchema = z
  .object({
    records: z.record(
      z.string(),
      z
        .object({
          contextId: z.string().regex(APP_GPU_CONTEXT_ID),
          command: z.string(),
          intermediateRoot: z.string(),
          ownerPid: pid,
          ownerBirth: z.string(),
          daemonPid: pid,
          daemonBirth: z.string(),
          workerPid: pid,
          workerBirth: z.string(),
          startedAt: z.number(),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((document, context) => {
    for (const [contextId, record] of Object.entries(document.records)) {
      if (record.contextId !== contextId)
        context.addIssue({ code: 'custom', message: `record ${contextId} names ${record.contextId}` });
    }
  });

/** The registry as this build writes it; a file in any other format fails the strict schema. */
function parseRegistry(value: unknown): RegistryDocument {
  return RegistryDocumentSchema.parse(value);
}

export function isAppGpuContextId(contextId: string): boolean {
  return APP_GPU_CONTEXT_ID.test(contextId.trim());
}

export function ownedGpuDaemonRegistryPath(): string {
  return path.join(appPathService.getAppStatePaths().appStateRoot, REGISTRY_FILE);
}

export function listAppDaemonContextsInIntermediateRoot(intermediateRoot: string): string[] {
  const directory = path.join(intermediateRoot, 'runtime', 'gpu_tool_cli');
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .flatMap((name) => {
      const match = /^daemon_state_(gpu-.+)\.json$/i.exec(name);
      return match && isAppGpuContextId(match[1]) ? [match[1]] : [];
    })
    .sort();
}

export function rememberOwnedGpuDaemon(record: OwnedGpuDaemonRecord, options: OwnedGpuDaemonStoreOptions = {}): void {
  if (!isAppGpuContextId(record.contextId)) {
    throw new AppError('GPU_OWNERSHIP_DENIED', `${record.contextId} is not an application-owned daemon context.`);
  }
  const document = readRegistry(options.registryPath);
  document.records[record.contextId] = { ...record, contextId: record.contextId };
  writeRegistry(document, options.registryPath);
}

export function forgetOwnedGpuDaemon(contextId: string, options: OwnedGpuDaemonStoreOptions = {}): void {
  const document = readRegistry(options.registryPath);
  if (!document.records[contextId]) return;
  delete document.records[contextId];
  writeRegistry(document, options.registryPath);
}

export function listOwnedGpuDaemons(options: OwnedGpuDaemonStoreOptions = {}): OwnedGpuDaemonRecord[] {
  return Object.values(readRegistry(options.registryPath).records);
}

type OwnedGpuDaemonHarvestOptions = OwnedGpuDaemonStoreOptions & {
  execute?: typeof gpuCliInvokerService.executeCLI;
  settings?: GpuCliInvokerSettings;
  signal?: AbortSignal;
  probeProcess?: (identity: ProcessIdentity) => ProcessLiveness;
  readCommandLine?: (pid: number) => string | null;
  terminateProcess?: (identity: ProcessIdentity) => ProcessTermination;
};

const ownerIdentity = (record: OwnedGpuDaemonRecord): ProcessIdentity => ({
  pid: record.ownerPid,
  birth: record.ownerBirth,
});
const daemonIdentity = (record: OwnedGpuDaemonRecord): ProcessIdentity => ({
  pid: record.daemonPid,
  birth: record.daemonBirth,
});
const workerIdentity = (record: OwnedGpuDaemonRecord): ProcessIdentity => ({
  pid: record.workerPid,
  birth: record.workerBirth,
});

export async function harvestOwnedGpuDaemons(
  options: OwnedGpuDaemonHarvestOptions = {},
): Promise<OwnedGpuDaemonHarvestResult> {
  const intermediateRoot = options.intermediateRoot ?? hostIntermediateRoot(options.settings);
  const discovered = listAppDaemonContextsInIntermediateRoot(intermediateRoot);
  let records: Map<string, OwnedGpuDaemonRecord>;
  try {
    records = new Map(listOwnedGpuDaemons(options).map((record) => [record.contextId, record]));
  } catch (error) {
    // Without a readable registry no daemon is provably ours: stop nothing and report, so the caller can carry on.
    const message = error instanceof Error ? error.message : String(error);
    logHarvest('error', 'GPU daemon ownership registry unreadable', message, { error: message, discovered });
    return { released: [], failed: [{ contextId: REGISTRY_FILE, error: message }], unconfirmed: discovered };
  }
  // Another instance (for example a Browser QA run with its own userData) may own these; they are not stopped.
  const unconfirmed = discovered.filter((contextId) => !records.has(contextId));
  if (unconfirmed.length) {
    logHarvest('warning', 'GPU daemon state without an ownership record left running', unconfirmed.join(', '), {
      unconfirmed,
    });
  }

  const released: string[] = [];
  const failed: OwnedGpuDaemonHarvestFailure[] = [];
  for (const record of records.values()) {
    try {
      options.signal?.throwIfAborted();
      const probe = options.probeProcess ?? probeProcess;
      const owner = probe(ownerIdentity(record));
      if (record.ownerPid !== process.pid && owner !== 'exited') {
        throw new AppError(
          'GPU_OWNERSHIP_BUSY',
          `owner ${record.ownerPid} is ${owner === 'alive' ? 'still alive' : 'unverifiable'}.`,
        );
      }
      const stateFile = path.join(
        record.intermediateRoot,
        'runtime',
        'gpu_tool_cli',
        `daemon_state_${record.contextId}.json`,
      );
      const dead =
        owner === 'exited' &&
        [daemonIdentity(record), workerIdentity(record)].every((identity) => probe(identity) === 'exited');
      // A dead owner, no native processes and no endpoint state need no CLI mutation.
      if (!dead || fs.existsSync(stateFile)) await stopOwnedDaemon(record, options);
      forgetOwnedGpuDaemon(record.contextId, options);
      released.push(record.contextId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ contextId: record.contextId, error: message });
      logHarvest('error', 'GPU daemon harvest failed', `${record.contextId}: ${message}`, {
        contextId: record.contextId,
        error: message,
      });
    }
  }
  return { released, failed, unconfirmed };
}

function logHarvest(severity: 'error' | 'warning', title: string, summary: string, raw: Record<string, unknown>): void {
  runtimeLogService.log({ scope: 'app', namespace: 'context', severity, title, summary, raw });
}

async function stopOwnedDaemon(record: OwnedGpuDaemonRecord, options: OwnedGpuDaemonHarvestOptions): Promise<void> {
  const current = withGpuHostRuntimeEnv(options.settings ?? settingsService.snapshot().user.tooling.gpuCli);
  const command = record.command.trim() || current.command.trim();
  const commandMissing =
    Boolean(command) && (path.isAbsolute(command) || command.includes(path.sep)) && !fs.existsSync(command);
  if (!command || commandMissing) {
    killVerifiedOwnedPids(record, options);
    return;
  }
  const binding = path.isAbsolute(command)
    ? resolveGpuInstallation({
        root: installationRootOfPython(command),
        noProgressTimeoutMs: current.noProgressTimeoutMs,
        env: current.env,
      })
    : current;
  const settings = withGpuHostRuntimeEnv({
    ...binding,
    enabled: true,
    command,
    env: {
      ...current.env,
      [GPU_INTERMEDIATE_ROOT_ENV]: record.intermediateRoot || current.env[GPU_INTERMEDIATE_ROOT_ENV],
    },
  });
  const execute =
    options.execute ??
    ((...args: Parameters<typeof gpuCliInvokerService.executeCLI>) => gpuCliInvokerService.executeCLI(...args));
  const invoke = async (cliCommand: string, args: string[], kind: string) =>
    parseGpuNativeResult(
      await execute(cliCommand, args, {
        contextId: record.contextId,
        abortSignal: options.signal,
        settings: settings,
      }),
      record.contextId,
      kind,
    );
  const cleared = await invoke(
    'context',
    ['clear', '--daemon-context', record.contextId],
    'gpu_tool.context.clear',
  ).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/no active daemon/i.test(message)) return null;
    throw error;
  });
  if (cleared && cleared.data.context_id && cleared.data.context_id !== record.contextId) {
    throw new AppError('GPU_CONTEXT_MISMATCH', 'context clear does not belong to the owned daemon.');
  }
  try {
    const stopped = await invoke('daemon', ['stop', '--daemon-context', record.contextId], 'gpu_tool.daemon.stop');
    if (stopped.data.stopped !== true) throw new AppError('GPU_CLOSE_FAILED', 'daemon shutdown was not confirmed.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no active daemon/i.test(message)) throw error;
    killVerifiedOwnedPids(record, options);
  }
}

function killVerifiedOwnedPids(
  record: OwnedGpuDaemonRecord,
  options: OwnedGpuDaemonHarvestOptions,
  identities: { daemon: ProcessIdentity; worker: ProcessIdentity } = {
    daemon: daemonIdentity(record),
    worker: workerIdentity(record),
  },
): void {
  const probe = options.probeProcess ?? probeProcess;
  const readCommandLine = options.readCommandLine ?? readProcessCommandLine;
  const terminate = options.terminateProcess ?? terminateProcessTree;
  const remaining: number[] = [];
  for (const [identity, expected] of [
    [identities.daemon, 'gpu_tool.daemon.server'],
    [identities.worker, 'gpu_tool.runtime.worker_main'],
  ] as const) {
    const liveness = probe(identity);
    if (liveness === 'exited') continue;
    // An unreadable identity or command line is never proof of exit and never authorizes a kill.
    const commandLine = liveness === 'alive' ? readCommandLine(identity.pid) : null;
    if (!commandLine?.includes(expected) || !commandLine.includes(record.contextId)) {
      throw new AppError(
        'GPU_CLOSE_FAILED',
        `pid ${identity.pid} is not a confirmed ${expected} for ${record.contextId}.`,
      );
    }
    if (terminate(identity) === 'unconfirmed') remaining.push(identity.pid);
  }
  if (remaining.length) throw new AppError('GPU_CLOSE_FAILED', `owned pids still running: ${remaining.join(', ')}`);
}

/** The daemon and worker main last verified for a context, as GPU Tool reports their births. */
export interface GpuContextProcesses {
  daemon: { pid: number; start_generation: string };
  worker: { pid: number; start_generation: string };
}

const identityOf = (birth: { pid: number; start_generation: string }): ProcessIdentity => ({
  pid: birth.pid,
  birth: birth.start_generation,
});

/** The context's daemon was started by this application process, so main may stop what it verifies as that daemon. */
export function ownsGpuContextDaemon(contextId: string, options: OwnedGpuDaemonStoreOptions = {}): boolean {
  return listOwnedGpuDaemons(options).some(
    (record) => record.contextId === contextId && record.ownerPid === process.pid,
  );
}

/** Both verified processes are gone, by pid and birth; an unreadable identity is never proof of exit. */
export function gpuContextProcessesExited(
  processes: GpuContextProcesses,
  probe: (identity: ProcessIdentity) => ProcessLiveness = probeProcess,
): boolean {
  return probe(identityOf(processes.daemon)) === 'exited' && probe(identityOf(processes.worker)) === 'exited';
}

/**
 * Stops an owned daemon that no longer answers: each verified process still running must be confirmed by its command
 * line as this context's GPU Tool daemon or worker before it is terminated, and both must then be gone.
 */
export function terminateOwnedGpuContext(
  contextId: string,
  processes: GpuContextProcesses,
  options: OwnedGpuDaemonHarvestOptions = {},
): void {
  const record = listOwnedGpuDaemons(options).find(
    (entry) => entry.contextId === contextId && entry.ownerPid === process.pid,
  );
  if (!record) throw new AppError('GPU_OWNERSHIP_DENIED', `${contextId} was not started by this application.`);
  killVerifiedOwnedPids(record, options, {
    daemon: identityOf(processes.daemon),
    worker: identityOf(processes.worker),
  });
  if (!gpuContextProcessesExited(processes, options.probeProcess))
    throw new AppError('GPU_CLOSE_FAILED', `the processes of ${contextId} did not exit.`);
}

/**
 * What closing a faulted context needs after a daemon-side rebuild decision: a silent owned daemon is stopped first,
 * and the processes that are now gone are returned so the close confirms their exit instead of asking them to stop.
 */
export function releaseFaultedGpuContext(
  contextId: string,
  classification: GpuRecoveryClassification,
  processes: GpuContextProcesses,
): GpuContextProcesses | undefined {
  if (classification.decision !== 'rebuild') return undefined;
  if (classification.reason === 'daemon-stopped') terminateOwnedGpuContext(contextId, processes);
  return classification.reason === 'daemon-stopped' || classification.reason === 'daemon-exited'
    ? processes
    : undefined;
}

function hostIntermediateRoot(settings?: GpuCliInvokerSettings): string {
  return (
    withGpuHostRuntimeEnv(settings ?? settingsService.snapshot().user.tooling.gpuCli).env[GPU_INTERMEDIATE_ROOT_ENV] ??
    ''
  );
}

/** A missing registry is empty; a damaged one throws `STORAGE_CORRUPT`, so no daemon is treated as ours. */
function readRegistry(registryPath?: string): RegistryDocument {
  return (
    readValidatedSync(registryPath ?? ownedGpuDaemonRegistryPath(), parseJsonWith(parseRegistry)) ?? { records: {} }
  );
}

function writeRegistry(document: RegistryDocument, registryPath?: string): void {
  writeFileAtomicSync(registryPath ?? ownedGpuDaemonRegistryPath(), `${JSON.stringify(document, null, 2)}\n`);
}
