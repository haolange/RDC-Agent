import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const fail = (message) => {
  console.error(`[session-projection] ${message}`);
  process.exit(1);
};

const read = (relativePath) => {
  const absolute = path.join(root, relativePath);
  if (!fs.existsSync(absolute)) {
    fail(`missing required file: ${relativePath}`);
  }
  return fs.readFileSync(absolute, 'utf8');
};

const gate = read('src/renderer/stores/sessionEventGate.ts');
const contract = read('docs/contracts/session-projection.md');
const design = read('ARCHITECTURE.md');
const agents = read('AGENTS.md');

if (!gate.includes('export function isActiveSessionEvent')) {
  fail('sessionEventGate must export isActiveSessionEvent');
}

if (!contract.includes('Active Session') || !contract.includes('isActiveSessionEvent')) {
  fail('docs/contracts/session-projection.md must define active-session gate');
}

if (!design.includes('session-projection.md')) {
  fail('ARCHITECTURE.md Authority Map must reference session-projection.md');
}

if (!agents.includes('check:session-projection')) {
  fail('AGENTS.md must mention check:session-projection');
}

// Session facts have one renderer source: records kept by main's revision, with pending intents laid on top.
const records = read('src/renderer/stores/sessionRecordStore.ts');
for (const required of [
  'export function isNewerSessionRevision',
  'export function useSessionView',
  'beginIntent',
  'settleIntent',
]) {
  if (!records.includes(required)) fail(`sessionRecordStore must provide ${required}`);
}
if (/\bcurrentSession\s*:/.test(read('src/renderer/stores/projectStore.ts'))) {
  fail('projectStore keeps currentSessionId and list rows only; the session record lives in sessionRecordStore');
}
if (/\b(selectedAgentId|currentMode)\b/.test(read('src/renderer/stores/layoutStore.ts'))) {
  fail('layoutStore must not mirror the session Agent; the pill derives from the session view');
}
const renderer = path.join(root, 'src/renderer');
const walk = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
for (const file of walk(renderer).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))) {
  if (/\bsetCurrentSession\(|applySessionRecordToStore/.test(fs.readFileSync(file, 'utf8'))) {
    fail(`${path.relative(root, file)} overwrites a session fact outside sessionRecordStore`);
  }
}
const sessionWrites = read('src/main/sessions/store/SessionRecordStore.ts');
if ((sessionWrites.match(/sessionRevisions\.written\(/g) || []).length < 3) {
  fail('every SessionRecordStore write must take a revision and broadcast session:recordChanged');
}
if (!contract.includes('session:recordChanged') || !contract.includes('useSessionView')) {
  fail('docs/contracts/session-projection.md must define session revisions and useSessionView');
}

const replay = read('src/renderer/lib/captureReplayIdentity.ts');
if (!read('src/renderer/stores/sessionDeviceStore.ts').includes('acceptsReplayState(current ?? null, next, next)'))
  fail('Session device projection must use the canonical scope/revision guard');
for (const required of [
  'next.projectId === scope.projectId',
  'next.sessionId === scope.sessionId',
  'next.generation',
  'next.revision',
]) {
  if (!replay.includes(required)) fail(`Capture replay must gate scope and revisions: ${required}`);
}
const runtime = read('src/main/gpu-tool/GpuSessionService.ts');
if (!runtime.includes('keyOf(scope)') || !runtime.includes('runGpuOperation'))
  fail('Capture runtime must retain scoped ownership and native serialization');

const lru = read('src/renderer/stores/sessionLru.ts');
if (!lru.includes('export const MAX_SESSION_CACHE_SIZE = 16')) {
  fail('sessionLru must define bounded MAX_SESSION_CACHE_SIZE = 16');
}
const bridge = read('src/renderer/app/bootstrap/useIpcEventBridge.ts');
const mainEffectMatch = bridge.match(/unsubscribeShellCommands\(\);\s*\n\s*\};\s*\n\s*\},\s*\[([^\]]*)\]/);
if (!mainEffectMatch || mainEffectMatch[1].includes('activeSessionId')) {
  fail('useIpcEventBridge main subscription effect must not depend on activeSessionId');
}

console.log('[session-projection] ok');
