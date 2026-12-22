import { appendFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ARTIFACT_READ_MAX_OUTPUT_BYTES } from '../sessions/artifacts/sessionArtifactContract';
import {
  baselineWorld,
  createInvestigationHarness,
  SESSION_ID,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { readArtifactPage } from '../testing/readArtifactPage';

async function withHarness(run: (harness: ReturnType<typeof createInvestigationHarness>) => Promise<void>) {
  const harness = createInvestigationHarness('rdc-inv-whole-');
  const root = realpathSync(harness.sessionPath);
  if (path.dirname(root) !== realpathSync(tmpdir()) || !path.basename(root).startsWith('rdc-inv-whole-')) {
    throw new Error('Unexpected fixture cleanup boundary.');
  }
  try {
    await run(harness);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const indexUri = 'session://investigation/index.json';

describe('investigation files beyond one output page', () => {
  it('continues reading and writing a valid index beyond the model output window', () =>
    withHarness(async ({ resolver, service }) => {
      const first = await writeDraft(service, 'world_state', baselineWorld('ws-first'));
      const target = resolver.resolve(SESSION_ID, indexUri).absolutePath;
      // Legal JSON whitespace crosses the output window without changing index semantics or the file quota.
      appendFileSync(target, ' '.repeat(ARTIFACT_READ_MAX_OUTPUT_BYTES));
      expect(() => JSON.parse(readFileSync(target, 'utf8'))).not.toThrow();
      expect(readArtifactPage(resolver, SESSION_ID, indexUri).truncated).toBe(true);
      expect((await service.snapshot(SESSION_ID)).list().map((item) => item.artifactId)).toEqual([
        first.manifest.artifactId,
      ]);
      const next = await writeDraft(service, 'world_state', baselineWorld('ws-second'));
      expect((await service.snapshot(SESSION_ID)).record(next.manifest.artifactId).record).toMatchObject({
        worldStateId: 'ws-second',
      });
      expect((await service.snapshot(SESSION_ID)).list()).toHaveLength(2);
    }));

  it('verifies a legitimately written record body larger than one output page', () =>
    withHarness(async ({ service }) => {
      const reason = 'bounded rationale '.repeat(Math.ceil(ARTIFACT_READ_MAX_OUTPUT_BYTES / 10)).trim();
      const world = { ...baselineWorld('ws-large-body'), benchmark: { status: 'not_measured' as const, reason } };
      const saved = await writeDraft(service, 'world_state', world);
      const read = (await service.snapshot(SESSION_ID)).record(saved.manifest.artifactId, saved.contentHash);
      expect(read.record).toEqual(world);
    }));
});
