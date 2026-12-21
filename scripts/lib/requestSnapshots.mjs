/**
 * Reads recorded provider request snapshots (`<userData>/state/llm-calls/...`), shared by the profile scripts.
 *
 * A request is stored as a manifest, `<scope>/<turn>/NNN-<id>.json`, that names its large parts by the sha256 of their
 * JSON; the parts are files of `<scope>/.blobs/`. Each part is checked against its name as it is read.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const PART_REF = /^[0-9a-f]{64}$/u;
/** Directories of a request store that hold no manifests: the parts, and a clear that has not finished. */
const SKIPPED_DIRECTORIES = new Set(['.blobs', '.cleared']);

function isSnapshot(value) {
  return Boolean(value) && typeof value === 'object' && 'promptPlan' in value && 'messages' in value;
}

const isRef = (value) => typeof value === 'string' && PART_REF.test(value);

/** A manifest names every part by hash; a request stored whole, in the earlier format, is malformed. */
function assertSnapshot(value, file) {
  const plan = value.promptPlan;
  if (
    !plan ||
    !isRef(plan.segments) ||
    !isRef(plan.systemPrompt) ||
    !Array.isArray(value.messages) ||
    !value.messages.every(isRef) ||
    !isRef(value.tools) ||
    !isRef(value.requestPlan) ||
    !isRef(value.controls) ||
    typeof value.callIndex !== 'number' ||
    typeof value.createdAt !== 'string'
  ) {
    throw new Error(`Malformed request snapshot: ${file}`);
  }
}

function listJsonFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(full);
      } else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full);
    }
  };
  visit(root);
  return files;
}

/** Reads parts by file, once each: a scope's requests share most of them. */
function partReader() {
  const parts = new Map();
  return (scopeDir, hash) => {
    const file = path.join(scopeDir, '.blobs', `${hash}.json`);
    if (parts.has(file)) return parts.get(file);
    const source = fs.readFileSync(file, 'utf8');
    if (crypto.createHash('sha256').update(source).digest('hex') !== hash) {
      throw new Error(`Request part does not hold the content its name records: ${file}`);
    }
    const value = JSON.parse(source);
    parts.set(file, value);
    return value;
  };
}

/** The request a manifest describes, its parts read from its scope's `.blobs`. */
function resolveSnapshot(manifest, file, readPart) {
  const scopeDir = path.dirname(path.dirname(file));
  const part = (hash) => readPart(scopeDir, hash);
  return {
    ...manifest,
    requestPlan: part(manifest.requestPlan),
    promptPlan: {
      ...manifest.promptPlan,
      segments: part(manifest.promptPlan.segments),
      systemPrompt: part(manifest.promptPlan.systemPrompt),
    },
    messages: manifest.messages.map(part),
    tools: part(manifest.tools),
    controls: part(manifest.controls),
  };
}

const completionFields = z.object({
  completedAt: z.string(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      cacheReadTokens: z.number().optional(),
      outputTokens: z.number().optional(),
    })
    .optional(),
});

function readCompletion(snapshotFile) {
  const file = snapshotFile.replace(/\.json$/u, '.completion.meta');
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return completionFields.parse(JSON.parse(source));
  } catch {
    throw new Error(`Malformed request completion: ${file}`);
  }
}

/** Read every request under the given roots, with its parts; other JSON files are counted, not parsed further. */
export function loadSnapshots(roots) {
  const snapshots = [];
  let ignoredFiles = 0;
  const readPart = partReader();
  for (const root of roots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);
    for (const file of listJsonFiles(root)) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isSnapshot(value)) {
        ignoredFiles += 1;
        continue;
      }
      assertSnapshot(value, file);
      const snapshot = resolveSnapshot(value, file, readPart);
      const completion = readCompletion(file);
      snapshots.push(completion ? { ...snapshot, ...completion } : snapshot);
    }
  }
  return { snapshots, ignoredFiles };
}

export function scopeKind(snapshot) {
  const turn = String(snapshot.turnId ?? '');
  if (turn.startsWith('compaction-handoff')) return 'compaction';
  if (turn.startsWith('permission-review')) return 'permission-review';
  if (turn.startsWith('closing-review')) return 'closing-review';
  // The snapshot keeps the execution scope id (`src/shared/utils/executionScope.ts`); only its folder name is escaped.
  return String(snapshot.sessionId ?? '').includes('::subagent::') ? 'subagent' : 'root';
}
