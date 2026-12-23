import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  baselineWorld,
  createInvestigationHarness,
  observedClaim,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { createKnowledgeTools } from './KnowledgeTools';
import { createDisposableCandidateService } from './KnowledgeCandidateService';
import type { KnowledgeQueryService } from './KnowledgeQueryService';

const CURRENT_CARD_HASH = 'c'.repeat(64);
const COMPARED_CARD_HASH = 'b'.repeat(64);
const toolContext = { workspaceRoot: '.', projectRootPath: null, projectId: null, sessionId: 'inv-session' };
const ownedDirectories: string[] = [];

afterEach(() => {
  for (const directory of ownedDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function proposalSession() {
  const { service, resolver, sessionId, sessionPath } = createInvestigationHarness('rdc-proposal-candidate-');
  ownedDirectories.push(sessionPath);
  await writeDraft(service, 'world_state', baselineWorld('distill-world'));
  const claim = await writeDraft(service, 'claim', observedClaim('distill-world', 'distill-claim'));
  const sourceRefs = [{ uri: claim.contentUri, expectedHash: claim.contentHash }];
  const item = {
    type: 'pattern',
    body: 'When the condition holds, check the distinguishing value first.',
    rationale: 'The investigation established it by direct observation.',
    scope: { api: 'Vulkan', gpuVendor: 'Qualcomm' },
    verification: { level: 'observed', note: 'Observed in replay.' },
    sourceRefs,
  };
  const proposal = await service.writeRecord(sessionId, () => ({
    kind: 'knowledge_proposal',
    mission: 'debugger',
    title: 'Distilled knowledge',
    summary: 'Two reusable checks',
    status: 'ready',
    sourceRefs: [{ artifactId: claim.manifest.artifactId, expectedHash: claim.contentHash }],
    record: {
      items: [
        {
          ...item,
          action: 'add',
          title: '先核对区分值',
          relatedCards: [],
          negative: {
            when: 'The output differs only on one GPU family.',
            whatFailed: 'Comparing pipeline state alone.',
            why: 'The state was identical on both devices.',
            evidence: 'The observed claim cites the replay value.',
            doNotRetryUnless: 'The pipeline state differs between devices.',
          },
        },
        {
          ...item,
          action: 'extend',
          title: '扩展已有检查',
          relatedCards: [
            { cardId: 'user:checks/existing.md', contentHash: COMPARED_CARD_HASH, relation: 'specializes' },
          ],
        },
      ],
    },
  }));
  const storeRoot = mkdtempSync(path.join(tmpdir(), 'rdc-proposal-store-'));
  ownedDirectories.push(storeRoot);
  const candidates = createDisposableCandidateService(storeRoot);
  const query = {
    cardVersions: async (ids: readonly string[]) => new Map(ids.map((id) => [id, CURRENT_CARD_HASH])),
  } as unknown as KnowledgeQueryService;
  const create = createKnowledgeTools(sessionId, {
    query,
    candidates,
    proposals: { investigation: service, artifacts: resolver },
  }).find((tool) => tool.name === 'knowledge_candidate_create')!;
  return { create, candidates, proposal, claim, sessionId };
}

describe('knowledge_candidate_create', () => {
  it('builds Candidates from the proposal record and skips an item whose related card changed since it was compared', async () => {
    const { create, candidates, proposal, sessionId } = await proposalSession();
    const result = await create.execute(
      'from-proposal',
      {
        proposal: { artifactId: proposal.manifest.artifactId, expectedHash: proposal.contentHash },
        explicitUserIntent: true,
      },
      undefined,
      undefined,
      toolContext,
    );

    expect(result.isError).toBe(false);
    expect(result.details).toMatchObject({
      created: [{ item: 1, title: '先核对区分值' }],
      refused: [{ item: 2, reason: expect.stringContaining('changed since the proposal compared it') }],
    });
    const [stored] = await candidates.listCandidates(sessionId);
    expect(stored?.card).toMatchObject({
      lifecycle: 'candidate',
      type: 'pattern',
      title: '先核对区分值',
      scope: { api: 'Vulkan', gpuVendor: 'Qualcomm' },
    });
    expect(stored?.card.body).toContain('## Failed Path');
    expect(stored?.card.body).toContain(
      `- Proposal: [Distilled knowledge](session://investigation/records/${proposal.manifest.artifactId}.json#`,
    );
    expect(stored?.card.body).toContain('- [Source 1](session://investigation/records/');
    expect(await candidates.listCandidates(sessionId)).toHaveLength(1);
  });

  it('fails the whole request for an item the proposal does not have or a record that is not a proposal', async () => {
    const { create, candidates, proposal, claim, sessionId } = await proposalSession();
    const outOfRange = await create.execute(
      'out-of-range',
      {
        proposal: { artifactId: proposal.manifest.artifactId, expectedHash: proposal.contentHash, items: [3] },
        explicitUserIntent: true,
      },
      undefined,
      undefined,
      toolContext,
    );
    const wrongKind = await create.execute(
      'wrong-kind',
      {
        proposal: { artifactId: claim.manifest.artifactId, expectedHash: claim.contentHash },
        explicitUserIntent: true,
      },
      undefined,
      undefined,
      toolContext,
    );

    expect(outOfRange).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('items 1-2') }] });
    expect(wrongKind).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('is a claim') }] });
    expect(await candidates.listCandidates(sessionId)).toHaveLength(0);
  });

  it('rejects an invalid scope before writing and keeps stated cards with non-Latin titles apart', async () => {
    const { create, candidates, sessionId } = await proposalSession();
    const stated = (title: string, scope: unknown) =>
      create.execute(
        title,
        { title, type: 'fact', body: 'Body', scope, explicitUserIntent: true },
        undefined,
        undefined,
        toolContext,
      );

    expect((await stated('无效范围', { api: 5 })).isError).toBe(true);
    expect(await candidates.listCandidates(sessionId)).toHaveLength(0);

    expect((await stated('阴影偏移过大', { api: 'Vulkan' })).isError).toBe(false);
    expect((await stated('法线贴图反转', {})).isError).toBe(false);
    const cardIds = (await candidates.listCandidates(sessionId)).map((candidate) => candidate.card.cardId);
    expect(new Set(cardIds).size).toBe(2);
  });
});
