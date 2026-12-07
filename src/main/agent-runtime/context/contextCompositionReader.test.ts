import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTEXT_NODE_TEXT_PAGE_CHARS } from '@shared/types/contextComposition';

const state = vi.hoisted(() => ({
  ledger: [] as unknown[],
  snapshots: new Map<string, unknown>(),
}));

vi.mock('../../sessions/store/sessionStores', () => ({
  sessionContextStore: { readUsageLedger: () => state.ledger },
}));

vi.mock('../prompt/RequestSnapshotStore', () => ({
  requestSnapshotStore: {
    read: (scopeId: string, turnKey: string, requestId: string) =>
      state.snapshots.get(`${scopeId}/${turnKey}/${requestId}`) ?? null,
  },
}));

import { encodePart } from '../prompt/requestSnapshotParts';
import { readContextComposition, readContextNodeText } from './contextCompositionReader';
import type { StoredRequest } from '../prompt/RequestSnapshotStore';
import type { ZodType } from 'zod';
import type { UsageLedgerLine } from '@shared/types/usageReport';

const CHILD_SCOPE = 'sess_1::subagent::task_1';

/** A stored request as the store returns it: the manifest names each part by its hash. */
function snapshot(id: string, content: string, inputTokens?: number): StoredRequest {
  const parts = new Map<string, unknown>();
  const ref = (value: unknown) => {
    const { hash } = encodePart(value);
    parts.set(hash, value);
    return hash;
  };
  const segments = [
    {
      id: 'core',
      kind: 'core-contract',
      scope: 'builtin',
      sourcePath: 'builtin://core',
      sourceHash: 'hash',
      precedence: 0,
      content,
      stability: 'stable',
      tokenEstimate: 0,
    },
  ];
  const manifest = {
    id,
    createdAt: '2026-12-07T00:00:00.000Z',
    route: { providerId: 'p', modelId: 'm', protocol: 'OpenAIResponses' },
    requestPlan: ref({ contextBudgetTokens: 10_000, contextWindowTokens: 12_000 }),
    promptPlan: { segments: ref(segments) },
    messages: [],
    tools: ref([]),
    composition: { deferredTools: [], delegates: ['analyzer'] },
    ...(inputTokens !== undefined ? { usage: { inputTokens, outputTokens: 1 } } : {}),
  } as unknown as StoredRequest['manifest'];
  return { manifest, part: <T>(hash: string, schema: ZodType<T>) => schema.parse(parts.get(hash)) };
}

function ledgerLine(scopeId: string, requestId: string): UsageLedgerLine {
  return {
    at: 1,
    scope: 'turn',
    runId: 'run_1',
    turnId: 'turn_1',
    scopeId,
    agentId: scopeId === CHILD_SCOPE ? 'analyzer' : 'general',
    providerId: 'p',
    modelId: 'm',
    inputTokens: 10,
    outputTokens: 1,
    promptBudgetTokens: 10_000,
    breakdown: [],
    tools: [],
    request: { turnKey: 'turn_1', requestId },
  };
}

describe('context composition reader', () => {
  beforeEach(() => {
    state.ledger = [];
    state.snapshots.clear();
  });

  it("composes the session's latest own request by default, scaled to what the provider reported", () => {
    state.ledger = [ledgerLine('sess_1', 'llm-call-1'), ledgerLine(CHILD_SCOPE, 'llm-call-2')];
    state.snapshots.set('sess_1/turn_1/llm-call-1', snapshot('llm-call-1', 'rules', 900));
    const composition = readContextComposition('sess_1', undefined);
    expect(composition).toMatchObject({
      request: { scopeId: 'sess_1', turnKey: 'turn_1', requestId: 'llm-call-1' },
      agentId: 'general',
      occupiedTokens: 900,
      calibrated: true,
      promptBudgetTokens: 10_000,
      delegates: ['analyzer'],
    });
  });

  it("reads a child scope's request under its root session and refuses another session's", () => {
    state.ledger = [ledgerLine(CHILD_SCOPE, 'llm-call-2')];
    state.snapshots.set(`${CHILD_SCOPE}/turn_1/llm-call-2`, snapshot('llm-call-2', 'child rules'));
    const ref = { scopeId: CHILD_SCOPE, turnKey: 'turn_1', requestId: 'llm-call-2' };
    expect(readContextComposition('sess_1', ref)).toMatchObject({ agentId: 'analyzer', calibrated: false });
    expect(readContextComposition('sess_2', ref)).toBeNull();
    expect(readContextNodeText('sess_2', ref, 'system_prompt/core', 0)).toBeNull();
  });

  it("returns a node's full text page by page", () => {
    const content =
      'one page of prose '.repeat(CONTEXT_NODE_TEXT_PAGE_CHARS).slice(0, CONTEXT_NODE_TEXT_PAGE_CHARS) + 'tail';
    state.snapshots.set('sess_1/turn_1/llm-call-3', snapshot('llm-call-3', content));
    const ref = { scopeId: 'sess_1', turnKey: 'turn_1', requestId: 'llm-call-3' };
    const first = readContextNodeText('sess_1', ref, 'system_prompt/core', 0)!;
    expect(first).toMatchObject({ offset: 0, total: content.length });
    expect(first.text).toHaveLength(CONTEXT_NODE_TEXT_PAGE_CHARS);
    expect(readContextNodeText('sess_1', ref, 'system_prompt/core', first.text.length)?.text).toBe('tail');
  });
});
