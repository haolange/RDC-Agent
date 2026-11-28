import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { parseJsonValue } from '@shared/utils/jsonValue';
import { renameWithRetrySync } from '../platform/fileRename';
import { writeFileAtomicSync } from '../runtime/atomicFile';
import { samePath } from '../platform/paths';
import { fileOperationBoundary } from '../runtime/FileOperationBoundary';
import { isWithinRoot, safeResolvePath } from '../runtime/toolFiles';
import { readRdcOutputIdentity, sameRdcOutput, type RdcOutputIdentity } from './rdcOutputIdentity';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
import type { RdcOperationDefinition } from './RdcOperationCatalog';
import type { RdcNativeEnvelope } from './RdcNativeProtocol';

type Args = Record<string, unknown>;
type Stage = { root: string; destination: string; requested: string; identity: fs.Stats; retain?: boolean };
type Published = { target: string; state: RdcOutputIdentity; stage: Stage; backup?: string };

function denied(message: string): never {
  throw new AppError('RDC_EXECUTION_DENIED', message);
}

function mapOutputs(
  definition: RdcOperationDefinition,
  args: Args,
  map: (target: string, original: unknown) => string,
  originalArgs: Args = args,
): Args {
  const mapped = { ...args };
  for (const { access, name } of definition.path_inputs) {
    const value = args[name];
    if (access !== 'write' || value == null) continue;
    const original = originalArgs[name];
    mapped[name] = Array.isArray(value)
      ? (value as string[]).map((item, index) => map(item, Array.isArray(original) ? original[index] : original))
      : map(value as string, original);
  }
  return mapped;
}

/** Validate the native writer's destination contract both before an approval and at execution. */
function inspectOutputTarget(operation: string, target: string): fs.Stats | undefined {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (operation === 'rd.session.observe') denied('Observation requires a fresh PNG path: ' + target);
  if (operation === 'rd.shader.edit_and_replace')
    denied('Shader replacement output_dir requires a new directory; choose a fresh path or omit output_dir.');
  if (!stat.isDirectory() && !stat.isFile()) denied('RDC output must be a regular file or directory: ' + target);
  return stat;
}

/** Only named regular files can receive overwrite authority; a directory never grants it to its contents. */
export function rdcExistingOutputFiles(definition: RdcOperationDefinition, args: Args): RdcOutputIdentity[] {
  const existing = new Map<string, RdcOutputIdentity>();
  mapOutputs(definition, args, (target) => {
    const state = inspectOutputTarget(definition.name, target)?.isFile() && readRdcOutputIdentity(target);
    if (state) existing.set(target, state);
    return target;
  });
  return [...existing.values()];
}

function checkedPath(target: string, context: ToolExecutionContext): string {
  const canonical = safeResolvePath(target, undefined, context);
  if (!samePath(target, canonical)) denied('RDC output path changed during execution: ' + target);
  return canonical;
}

function sameFile(left: fs.Stats, right?: fs.Stats): boolean {
  return left.dev === right?.dev && left.ino === right.ino;
}

function removeEmptyDirectory(directory: string): void {
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    // A concurrent producer or a partial native intervention can own files here.
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(String((error as NodeJS.ErrnoException).code))) throw error;
  }
}

function moveToPrivateDirectory(target: string, stage: Stage): string {
  const moved = path.join(fs.mkdtempSync(path.join(stage.root, '.previous-')), 'file');
  renameWithRetrySync(target, moved);
  return moved;
}

/** A later producer always wins the public name. Its bytes and the displaced file both survive. */
function restoreMovedFile(moved: string, target: string, stage: Stage): void {
  try {
    fs.linkSync(moved, target);
  } catch (cause) {
    stage.retain = true;
    throw new AppError(
      'RDC_EXECUTION_DENIED',
      `Could not restore ${target} exclusively. Displaced file retained at ${moved}.`,
      { cause },
    );
  }
}

function relocate(value: unknown, stages: readonly Stage[]): unknown {
  if (typeof value === 'string' && path.isAbsolute(value)) {
    const stage = stages.find(({ root }) => isWithinRoot(value, root));
    if (stage) return path.join(stage.destination, path.relative(stage.root, value));
  }
  if (Array.isArray(value)) return value.map((item: unknown) => relocate(item, stages));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, relocate(item, stages)]));
  return value;
}

/** Native writers receive isolated paths with the requested basename and directory shape.
 * Each link publishes a complete regular file and fails atomically if a concurrent export won the name.
 */
export class RdcOutputFiles {
  readonly args: Args;
  private readonly stages: Stage[] = [];
  private readonly createdDirs: { target: string; identity: fs.Stats }[] = [];
  private readonly published: Published[] = [];
  private readonly allowed: readonly RdcOutputIdentity[];
  private committed = false;

  constructor(
    private readonly definition: RdcOperationDefinition,
    args: Args,
    private readonly context: ToolExecutionContext,
    originalArgs: Args = args,
  ) {
    this.allowed = context.rdcOverwriteFiles ?? [];
    try {
      this.args = mapOutputs(
        definition,
        args,
        (target, original) => {
          const staged = this.stage(target);
          // Native SaveTexture distinguishes a directory hint from an extension, even for a new directory.
          return typeof original === 'string' && /[\\/]$/.test(original) ? staged + path.sep : staged;
        },
        originalArgs,
      );
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get hasOutputs(): boolean {
    return this.stages.length > 0 || this.createdDirs.length > 0;
  }

  private stage(target: string): string {
    checkedPath(target, this.context);
    const stat = inspectOutputTarget(this.definition.name, target);
    if (this.definition.name === 'rd.shader.edit_and_replace') {
      // The daemon stores these exact paths with the applied replacement. Reserve its directory before the edit.
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.mkdirSync(target, { mode: 0o700 });
      this.createdDirs.push({ target, identity: fs.lstatSync(target) });
      return target;
    }
    const approved = this.approvedFile(target);
    if (approved && !sameRdcOutput(approved, readRdcOutputIdentity(target)))
      denied('Approved RDC output changed before execution: ' + target);
    if (stat?.isFile() && !approved) denied('RDC output already exists; choose a fresh path: ' + target);
    let destination = path.dirname(target);
    while (!fs.existsSync(destination)) destination = path.dirname(destination);
    const container = checkedPath(stat?.isDirectory() ? target : destination, this.context);
    const root = fs.mkdtempSync(path.join(container, '.rdc-export-'));
    this.stages.push({ root, destination, requested: target, identity: fs.lstatSync(root) });
    const staged = path.join(root, path.relative(destination, target));
    if (stat?.isDirectory() && staged !== root) fs.mkdirSync(staged);
    return staged;
  }

  private approvedFile(target: string): RdcOutputIdentity | undefined {
    return this.definition.name === 'rd.session.observe'
      ? undefined
      : this.allowed.find((file) => samePath(file.path, target));
  }

  private publishFile(source: string, target: string, stage: Stage): void {
    const approved = samePath(target, stage.requested) ? this.approvedFile(target) : undefined;
    let backup: string | undefined;
    if (approved) {
      if (!sameRdcOutput(approved, readRdcOutputIdentity(target)))
        denied('Approved RDC output changed before publication: ' + target);
      backup = moveToPrivateDirectory(target, stage);
      // A producer can replace the target between stat and rename. Verify what we actually moved.
      if (!sameRdcOutput(approved, readRdcOutputIdentity(backup), true)) {
        restoreMovedFile(backup, target, stage);
        denied('Approved RDC output changed during publication: ' + target);
      }
    } else if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      denied('RDC output already exists; choose a fresh path: ' + target);
    }
    try {
      fs.linkSync(source, target);
    } catch (error) {
      if (backup) restoreMovedFile(backup, target, stage);
      throw error;
    }
    this.published.push({ target, state: readRdcOutputIdentity(source)!, stage, backup });
  }

  private publishTree(directory: string, stage: Stage): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const source = path.join(directory, entry.name);
      const target = checkedPath(path.join(stage.destination, path.relative(stage.root, source)), this.context);
      const boundary = fileOperationBoundary(target);
      if (boundary.readOnly || (boundary.protected && !samePath(target, stage.requested))) denied(boundary.reason);
      if (entry.isDirectory()) {
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat) {
          fs.mkdirSync(target);
          this.createdDirs.push({ target, identity: fs.lstatSync(target) });
        } else if (!stat.isDirectory()) denied('RDC output directory is occupied: ' + target);
        this.publishTree(source, stage);
      } else if (entry.isFile()) {
        if (
          (this.definition.name === 'rd.export.shader_bundle' && entry.name === 'shader_bundle.json') ||
          (this.definition.name === 'rd.export.cbuffer_dump' && /^cbuffer_.*\.json$/.test(entry.name))
        ) {
          const manifest = parseJsonValue(fs.readFileSync(source, 'utf8'));
          writeFileAtomicSync(source, JSON.stringify(relocate(manifest, this.stages), null, 2));
        }
        this.publishFile(source, target, stage);
      } else denied('Unsupported native output entry: ' + entry.name);
    }
  }

  publish(payload: RdcNativeEnvelope): RdcNativeEnvelope {
    if (!this.stages.length) return payload;
    for (const stage of this.stages) {
      checkedPath(stage.root, this.context);
      if (!sameFile(stage.identity, fs.lstatSync(stage.root, { throwIfNoEntry: false })))
        denied('RDC staging directory changed during execution.');
      this.publishTree(stage.root, stage);
    }
    return relocate(payload, this.stages) as RdcNativeEnvelope;
  }

  /** A derived image may sign evidence only if this very operation published that file. */
  evidenceImage(args: Args, result: Args): RdcOutputIdentity | undefined {
    const image = result.image_path ?? result.saved_path;
    if (typeof args.output_path !== 'string' || typeof image !== 'string') return undefined;
    const file = this.published.find(({ target }) => samePath(target, image));
    if (!file) throw new AppError('RDC_EVIDENCE_INVALID', 'Native image result did not name a published output.');
    return { ...file.state, path: file.target };
  }

  commit(): void {
    this.committed = true;
  }

  private rollbackFile({ target, state, backup, stage }: Published): void {
    checkedPath(target, this.context);
    if (sameRdcOutput(state, readRdcOutputIdentity(target))) {
      const moved = moveToPrivateDirectory(target, stage);
      if (!sameRdcOutput(state, readRdcOutputIdentity(moved), true)) restoreMovedFile(moved, target, stage);
    }
    if (backup) restoreMovedFile(backup, target, stage);
  }

  close(): void {
    const errors: unknown[] = [];
    const attempt = (action: () => void, stage?: Stage) => {
      try {
        action();
      } catch (error) {
        if (stage) stage.retain = true;
        errors.push(error);
      }
    };
    if (!this.committed) {
      for (const file of this.published.reverse()) attempt(() => this.rollbackFile(file), file.stage);
      for (const { target, identity } of this.createdDirs.reverse())
        attempt(() => {
          checkedPath(target, this.context);
          if (sameFile(identity, fs.lstatSync(target, { throwIfNoEntry: false }))) removeEmptyDirectory(target);
        });
    }
    // A blocked restoration keeps its backup while independent outputs still roll back.
    for (const { root, identity, retain } of this.stages) {
      if (!retain)
        attempt(() => {
          checkedPath(root, this.context);
          if (sameFile(identity, fs.lstatSync(root, { throwIfNoEntry: false })))
            fs.rmSync(root, { recursive: true, force: true });
        });
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, errors.map(String).join(' | '));
  }
}
