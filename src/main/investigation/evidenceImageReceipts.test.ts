import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { artifactizeToolResult } from '../agent-runtime/tools/ToolResultArtifactizer';
import { resetSessionArtifactQuotaLedger } from '../sessions/artifacts/SessionArtifactQuota';
import { toolReceiptImageRefs } from '../sessions/artifacts/ToolReceiptImages';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { readArtifactPage } from '../testing/readArtifactPage';
import type { EvidenceRecord } from '@shared/types/renderdocInvestigation';

const dirs: string[] = [];
afterEach(() => {
  resetSessionArtifactQuotaLedger();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000000115c489', 'hex');

async function imageReceipt() {
  const harness = createInvestigationHarness();
  dirs.push(harness.sessionPath);
  const result = artifactizeToolResult({
    sessionId: SESSION_ID,
    toolCallId: 'crop',
    toolName: 'read_image',
    resolver: harness.resolver,
    pinBelowThreshold: true,
    result: { content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] },
  });
  const receipt = (result.details as { evidenceArtifact: { ref: string } }).evidenceArtifact.ref;
  const [image] = toolReceiptImageRefs(harness.resolver, SESSION_ID, receipt);
  await writeDraft(harness.service, 'world_state', baselineWorld('ws-a'));
  return { ...harness, receipt, image: image! };
}

it('adds the tool result that produced a cited image to the Evidence it writes', async () => {
  const { service, resolver, receipt, image } = await imageReceipt();
  const written = await writeDraft(service, 'evidence', evidenceOf('ws-a', image, 'ev-image'));
  const receiptHash = readArtifactPage(resolver, SESSION_ID, receipt, { limit: 1 }).hash;
  expect((written.record as EvidenceRecord).artifactRefs).toEqual([
    { uri: image.uri, expectedHash: image.hash },
    { uri: receipt, expectedHash: receiptHash },
  ]);
});

it('refuses Evidence that cites an image no tool result lists', async () => {
  const { service, image } = await imageReceipt();
  const unlisted = { uri: image.uri.replace(/[a-f0-9]{64}/u, '0'.repeat(64)), hash: image.hash };
  await expect(
    async () => await writeDraft(service, 'evidence', evidenceOf('ws-a', unlisted, 'ev-unlisted')),
  ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/u);
});
