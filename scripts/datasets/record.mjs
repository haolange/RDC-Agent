/**
 * One stored session read back with the application's own schemas: its committed turns, usage ledger, investigation
 * records, knowledge candidates and session artifacts. Anything that does not parse rejects the whole session.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { appSource } from '../lib/appSource.mjs';
import { Rejection } from './reject.mjs';

const { SessionRecordSchema, SessionContextTurnEntrySchema, ConversationHistoryRecordSchema, UsageLedgerLineSchema } =
  appSource('main/sessions/store/storageSchema');
const { InvestigationIndexDocumentSchema, parseInvestigationRecord } = appSource(
  'main/investigation/investigationRecordSchemas',
);
const { KnowledgeStateDocumentSchema, KNOWLEDGE_STATE_FILE } = appSource('main/knowledge/knowledgeStateSchema');
const { parseSessionArtifactUri, isSessionArtifactizedEnvelope, SESSION_ARTIFACT_ROOT_DIR } = appSource(
  'main/sessions/artifacts/sessionArtifactContract',
);
const { resolveVisibleConversationMessages } = appSource('shared/conversation/conversationBranchResolver');
const { resolveCanonicalUserDataPath } = appSource('main/runtime/userDataPath');
const { defaultAppDataDir } = appSource('main/platform/paths');

const BranchStateSchema = z
  .object({
    sessionId: z.string(),
    rootBranchId: z.string(),
    activeLeafBranchId: z.string(),
    forks: z.array(z.looseObject({ forkId: z.string(), branches: z.array(z.looseObject({ branchId: z.string() })) })),
  })
  .loose();

export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const bareHash = (hash) => hash.replace(/^sha256:/u, '');

export function defaultSessionsRoot() {
  const userData = resolveCanonicalUserDataPath(process.env.GPU_AGENT_USER_DATA, defaultAppDataDir());
  return path.join(userData, 'state', 'sessions');
}

const subdirectories = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name));

/** Every session directory under `<root>/<projectId>/<sessionId>`. */
export function listSessionDirs(root) {
  if (!fs.existsSync(root)) throw new Error(`No sessions directory: ${root}`);
  return subdirectories(root)
    .flatMap(subdirectories)
    .filter((dir) => fs.existsSync(path.join(dir, 'session.json')))
    .sort();
}

/** A session named by id (searched under `root`) or by its directory. */
export function findSessionDir(root, reference) {
  if (fs.existsSync(path.join(reference, 'session.json'))) return path.resolve(reference);
  const found = listSessionDirs(root).filter((dir) => path.basename(dir) === reference);
  if (found.length !== 1) throw new Error(`${found.length} sessions are named ${reference} under ${root}`);
  return found[0];
}

function parsed(file, parse) {
  try {
    return parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Rejection('unparsable-record', `${file}: ${error.message}`);
  }
}

const readJson = (file, schema) => parsed(file, (text) => schema.parse(JSON.parse(text)));

const readLines = (file, schema) =>
  fs.existsSync(file)
    ? parsed(file, (text) =>
        text
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => schema.parse(JSON.parse(line))),
      )
    : [];

/** The turns on the branch the person is looking at; a turn committed twice counts once, as last written. */
function visibleTurns(dir, turns) {
  const latest = [...new Map(turns.map((turn) => [turn.turnId, turn])).values()];
  const branchFile = path.join(dir, 'conversation-branches.json');
  if (!fs.existsSync(branchFile)) return latest;
  const branches = readJson(branchFile, BranchStateSchema);
  if (!branches.forks.length) return latest;
  const lines = readLines(path.join(dir, 'conversation.jsonl'), ConversationHistoryRecordSchema);
  const messages = new Map(lines.filter((line) => line.op !== 'delta').map((line) => [line.id, line]));
  const visible = new Set(
    resolveVisibleConversationMessages([...messages.values()], branches).map((message) => message.turnId),
  );
  return latest.filter((turn) => visible.has(turn.turnId));
}

/** `session://` files of one session. A stored JSON value split into chunks is joined before it is parsed. */
export function artifactReader(sessionDir) {
  const root = path.join(sessionDir, SESSION_ARTIFACT_ROOT_DIR);
  function read(uri, expectedHash) {
    let parsedUri;
    try {
      parsedUri = parseSessionArtifactUri(uri);
    } catch (error) {
      throw new Rejection('invalid-artifact-uri', `${uri}: ${error.message}`);
    }
    const { category, relativePath } = parsedUri;
    const file = path.join(root, category, relativePath);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Rejection('missing-artifact', uri);
    const bytes = fs.readFileSync(file);
    const hash = sha256(bytes);
    if (expectedHash && bareHash(expectedHash) !== hash) throw new Rejection('artifact-hash-mismatch', uri);
    return { bytes, hash };
  }
  function readValue(uri, expectedHash) {
    const text = read(uri, expectedHash).bytes.toString('utf8');
    try {
      const value = JSON.parse(text);
      return value?.encoding === 'json-chunks' ? JSON.parse(value.chunks.join('')) : value;
    } catch (error) {
      throw new Rejection('unparsable-record', `${uri}: ${error.message}`);
    }
  }
  /** Stored tool results by the id of the call that produced them, a delegated child's calls among them. */
  function envelopes() {
    const dir = path.join(root, 'tool-outputs');
    const found = new Map();
    if (!fs.existsSync(dir)) return found;
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith('.json')) continue;
      const uri = `session://tool-outputs/${name}`;
      const value = readValue(uri);
      if (isSessionArtifactizedEnvelope(value)) found.set(value.source.toolCallId, { uri, ...value });
    }
    return found;
  }
  return { read, readValue, envelopes };
}

/** The ready records of the session's investigation, each checked against its schema and recorded content hash. */
function investigationRecords(dir, artifacts) {
  const indexFile = path.join(dir, SESSION_ARTIFACT_ROOT_DIR, 'investigation', 'index.json');
  if (!fs.existsSync(indexFile)) return [];
  const index = readJson(indexFile, InvestigationIndexDocumentSchema);
  return index.artifacts
    .filter((entry) => entry.status === 'ready')
    .map((entry) => {
      const value = artifacts.readValue(entry.contentUri, entry.contentHash);
      try {
        return { entry, record: parseInvestigationRecord(entry.recordType, value) };
      } catch (error) {
        throw new Rejection('unparsable-record', `${entry.contentUri}: ${error.message}`);
      }
    })
    .sort((left, right) => String(left.entry.createdAt).localeCompare(String(right.entry.createdAt)));
}

export function loadSession(sessionDir) {
  const session = readJson(path.join(sessionDir, 'session.json'), SessionRecordSchema);
  const turns = readLines(path.join(sessionDir, 'session-context.jsonl'), SessionContextTurnEntrySchema);
  if (!turns.length) throw new Rejection('empty-session', `${sessionDir} has no committed turn`);
  const artifacts = artifactReader(sessionDir);
  const visible = visibleTurns(sessionDir, turns);
  if (!visible.length) throw new Rejection('empty-session', `${sessionDir} has no turn on its visible branch`);
  const stateFile = path.join(sessionDir, KNOWLEDGE_STATE_FILE);
  return {
    dir: sessionDir,
    session,
    turns,
    visibleTurns: visible,
    ledger: readLines(path.join(sessionDir, 'usage-ledger.jsonl'), UsageLedgerLineSchema),
    artifacts,
    records: investigationRecords(sessionDir, artifacts),
    candidates: fs.existsSync(stateFile) ? readJson(stateFile, KnowledgeStateDocumentSchema).candidates : [],
  };
}
