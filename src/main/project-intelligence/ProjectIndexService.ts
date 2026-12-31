/**
 * The source index of each opened project: one build per root at a time, off the main thread in the bundle, shared by
 * everyone who asks while it runs, and persisted in application state, never in the project.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AppError } from '@shared/errors/appError';
import { appPathService } from '../runtime/AppPathService';
import { sha256Hex } from '../runtime/contentHash';
import { fileReadProtectedRoots } from '../runtime/FileOperationBoundary';
import { runtimeLogService } from '../runtime/RuntimeLogService';
import { buildProjectIndex, type ProjectIndexBuildRequest, type ProjectIndexBuildResult } from './buildProjectIndex';
import { PROJECT_INDEX_LIMITS, type ProjectIndex, type ProjectIndexLimits } from './projectIndexSchema';

/** A finished build answers for the tree for this long, so one turn's calls do not each walk it again. */
const FRESH_MS = 10_000;

export interface ProjectIndexServiceDependencies {
  indexDirectory(): string;
  protectedRoots(): string[];
  reportRebuild(indexPath: string, reason: string): void;
  build(request: ProjectIndexBuildRequest, signal: AbortSignal): Promise<ProjectIndexBuildResult>;
  limits: ProjectIndexLimits;
  now(): number;
}

interface RunningBuild {
  result: Promise<ProjectIndexBuildResult>;
  controller: AbortController;
  /** Callers still interested; the build is cancelled when the last of them cancels. */
  waiters: number;
}

interface ProjectState {
  last?: ProjectIndexBuildResult;
  builtAt: number;
  running?: RunningBuild;
}

interface WaitOptions {
  signal?: AbortSignal;
  /** Give up waiting after this long and take the previous index; the build goes on. */
  waitMs?: number;
}

/** Only the bundle ships the compiled worker beside the main entry; running from source builds on this thread. */
function buildOffThread(request: ProjectIndexBuildRequest, signal: AbortSignal): Promise<ProjectIndexBuildResult> {
  const workerPath = path.join(__dirname, 'projectIndexWorker.js');
  if (!fs.existsSync(workerPath)) return buildProjectIndex(request, signal);
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData: request });
    worker.unref();
    const abort = () => worker.postMessage('abort');
    signal.addEventListener('abort', abort, { once: true });
    worker.on('message', (message: { result?: ProjectIndexBuildResult; error?: string }) => {
      if (message.result) resolve(message.result);
      else reject(new Error(message.error ?? 'Project index worker returned no result.'));
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      signal.removeEventListener('abort', abort);
      reject(new Error(`Project index worker exited with code ${code}.`));
    });
  });
}

function defaultDependencies(): ProjectIndexServiceDependencies {
  return {
    indexDirectory: () => appPathService.getAppStatePaths().projectIndexPath,
    protectedRoots: fileReadProtectedRoots,
    reportRebuild: (indexPath, reason) => {
      runtimeLogService.log({
        scope: 'app',
        namespace: 'context',
        severity: 'warning',
        title: 'Project index rebuilt',
        summary: 'The stored source index could not be used and was rebuilt from the project.',
        raw: { indexPath, reason },
      });
    },
    build: buildOffThread,
    limits: PROJECT_INDEX_LIMITS,
    now: Date.now,
  };
}

const cancelled = () => new AppError('REQUEST_CANCELLED', 'project indexing was cancelled.');

export class ProjectIndexService {
  private readonly projects = new Map<string, ProjectState>();
  private readonly deps: () => ProjectIndexServiceDependencies;

  constructor(overrides: Partial<ProjectIndexServiceDependencies> = {}) {
    this.deps = () => ({ ...defaultDependencies(), ...overrides });
  }

  /** The current index of a project, building or refreshing it first. */
  async get(projectRoot: string, signal?: AbortSignal): Promise<ProjectIndex> {
    const { state, root } = await this.open(projectRoot, signal);
    if (this.isFresh(state)) return state.last!.index;
    const result = await this.wait(this.joinable(root, state), { signal });
    return result!.index;
  }

  /**
   * The index as far as it is available within `waitMs`: the current one, else the previous one, else null. A build
   * that takes longer goes on.
   */
  async getWithin(projectRoot: string, waitMs: number, signal?: AbortSignal): Promise<ProjectIndex | null> {
    const { state, root } = await this.open(projectRoot, signal);
    if (this.isFresh(state)) return state.last!.index;
    const result = await this.wait(this.joinable(root, state), { signal, waitMs });
    return result?.index ?? state.last?.index ?? null;
  }

  private async open(projectRoot: string, signal?: AbortSignal): Promise<{ root: string; state: ProjectState }> {
    if (signal?.aborted) throw cancelled();
    const root = await fs.promises.realpath(projectRoot);
    const state = this.projects.get(root) ?? { builtAt: 0 };
    this.projects.set(root, state);
    return { root, state };
  }

  private isFresh(state: ProjectState): boolean {
    return !!state.last && !state.running && this.deps().now() - state.builtAt < FRESH_MS;
  }

  /** The build under way, unless its last waiter cancelled it. */
  private joinable(root: string, state: ProjectState): RunningBuild {
    return state.running && !state.running.controller.signal.aborted ? state.running : this.start(root, state);
  }

  private start(root: string, state: ProjectState): RunningBuild {
    const deps = this.deps();
    const controller = new AbortController();
    const indexPath = path.join(deps.indexDirectory(), `${sha256Hex(root).slice(0, 32)}.json`);
    const request = { root, indexPath, protectedRoots: deps.protectedRoots(), limits: deps.limits };
    const result = deps
      .build(request, controller.signal)
      .then((built) => {
        state.last = built;
        state.builtAt = deps.now();
        if (built.rebuiltBecause) deps.reportRebuild(indexPath, built.rebuiltBecause);
        return built;
      })
      .finally(() => {
        if (state.running?.controller === controller) state.running = undefined;
      });
    // A waiter that stopped waiting must not leave the failure unhandled; the next request builds again.
    result.catch(() => undefined);
    state.running = { result, controller, waiters: 0 };
    return state.running;
  }

  private wait(running: RunningBuild, options: WaitOptions): Promise<ProjectIndexBuildResult | null> {
    running.waiters += 1;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        done();
        running.waiters -= 1;
        if (running.waiters === 0) running.controller.abort();
        reject(cancelled());
      };
      // It may have been cancelled while the root was being resolved.
      if (options.signal?.aborted) return abort();
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.waitMs !== undefined) {
        timer = setTimeout(() => {
          done();
          resolve(null);
        }, options.waitMs);
      }
      running.result.then(
        (result) => {
          done();
          resolve(result);
        },
        (error: unknown) => {
          done();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}

export const projectIndexService = new ProjectIndexService();
