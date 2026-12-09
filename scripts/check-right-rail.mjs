import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const fail = (message) => {
  console.error(`[right-rail] ${message}`);
  process.exit(1);
};

const read = (relativePath) => {
  const absolute = path.join(root, relativePath);
  if (!fs.existsSync(absolute)) fail(`missing required file: ${relativePath}`);
  return fs.readFileSync(absolute, 'utf8');
};

const requireText = (source, text, message) => {
  if (!source.includes(text)) fail(message);
};

const forbidText = (source, text, message) => {
  if (source.includes(text)) fail(message);
};

// 6-tab single-track Session Right Rail contract.
const tracePanel = read('src/renderer/features/right-rail/SessionRightRail.tsx');
if (
  !/id: 'tasks'[\s\S]*id: 'artifacts'[\s\S]*id: 'outputs'[\s\S]*id: 'context'[\s\S]*id: 'capture'[\s\S]*id: 'steering'/.test(
    tracePanel,
  )
) {
  fail('SessionRightRail must offer Tasks / Artifacts / Outputs / Context / Capture / Interject in that order');
}

const rightRail = read('src/renderer/features/right-rail/RightRail.tsx');
for (const required of ['rightRailTarget', 'ProjectCaptureImportPanel', "rightRailTarget !== 'session'"]) {
  requireText(rightRail, required, `RightRail must retain ${required}`);
}

const layoutConstants = read('src/shared/constants/layout.ts');
requireText(
  layoutConstants,
  'RIGHT_RAIL_DRAWER_BREAKPOINT = 920',
  'right rail drawer must enter only once the work surface is genuinely narrow',
);

const traceTypes = read('src/shared/types/trace.ts');
for (const requiredContract of [
  'task: TaskContextPanelViewModel;',
  'rdc: RdcContextPanelViewModel;',
  "export type TraceArtifactSource = 'report' | 'evidence' | 'image' | 'document' | 'data' | 'other';",
  'export interface InvestigationArtifactRow',
  'contentHash: string;',
  'export interface InvestigationArtifactsPanelViewModel',
  'export interface OutputsPanelViewModel',
  'artifacts: InvestigationArtifactsPanelViewModel;',
  'outputs: OutputsPanelViewModel;',
]) {
  requireText(traceTypes, requiredContract, `trace contract must retain ${requiredContract}`);
}

const channels = read('src/shared/renderer-api/channels.ts');
forbidText(channels, 'session:outputs:list', 'IPC channel registry must not retain session:outputs:list');
forbidText(channels, 'session:investigation:', 'IPC channel registry must not add session:investigation channels');
requireText(
  channels,
  "'investigation:read': 'read'",
  'IPC channel registry must expose investigation:read classified as read',
);

const docs = {
  design: read('ARCHITECTURE.md'),
  uiSpec: read('docs/ui/workbench-and-transcript.md'),
  traceProtocol: read('docs/architecture/agentic-trace-protocol.md'),
  sessionProjectionContract: read('docs/contracts/session-projection.md'),
  specDrivenDevelopment: read('docs/architecture/rdc-runtime.md'),
  agents: read('AGENTS.md'),
};
for (const [source, requiredTextValue, label] of [
  [docs.design, 'Right Rail Authority', 'DESIGN right rail authority'],
  [docs.uiSpec, '## Right Rail', 'UI right rail specification'],
  [docs.traceProtocol, '## Outputs lane', 'trace output projection contract'],
  [docs.traceProtocol, '## Context and Capture lanes', 'trace context projection contract'],
  [docs.sessionProjectionContract, '## Right Rail scoped payloads', 'session projection scope contract'],
  [docs.specDrivenDevelopment, '## Right Rail projection', 'RDC right rail contract'],
  [docs.agents, '## Right Rail single-track gate', 'AGENTS right rail gate'],
]) {
  requireText(source, requiredTextValue, `missing ${label}`);
}
for (const [name, source] of Object.entries(docs)) {
  requireText(
    source,
    'Tasks / Artifacts / Outputs / Context / Capture / Interject',
    `${name} must describe the six-card Session rail`,
  );
}

console.log('[right-rail] OK');
