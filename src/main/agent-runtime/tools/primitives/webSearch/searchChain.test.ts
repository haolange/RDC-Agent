import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { lookupMock, requestPinnedMock } = vi.hoisted(() => ({ lookupMock: vi.fn(), requestPinnedMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));
vi.mock('../../../../runtime/net/pinnedTransport', () => ({ requestPinned: requestPinnedMock }));

import { clearSearchPassOver, runSearchChain, searchUnavailableError, type SearchChainEntry } from './searchChain';

const parallelReply = readFileSync(new URL('./__fixtures__/parallel-relaxed-precision.json', import.meta.url), 'utf8');
const QUERY = 'Adreno Vulkan RelaxedPrecision unpack UNorm4x8 OR half4 bug';

const entry = (kind: SearchChainEntry['kind'], key: string | null = null): SearchChainEntry => ({
  id: kind,
  kind,
  label: kind === 'exa' ? 'Exa' : kind === 'parallel' ? 'Parallel' : kind === 'tavily' ? 'Tavily' : 'Web page search',
  enabled: true,
  key,
});
const hosts = () => requestPinnedMock.mock.calls.map(([pinned]) => (pinned as { hostname: string }).hostname);

describe('runSearchChain', () => {
  beforeEach(() => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    requestPinnedMock.mockReset();
    for (const id of ['exa', 'parallel', 'tavily', 'web-page']) clearSearchPassOver(id);
  });

  it('passes over a rate-limited service until it is cleared or the pause ends', async () => {
    requestPinnedMock.mockImplementation((pinned: { hostname: string }) =>
      Promise.resolve(
        pinned.hostname === 'mcp.exa.ai'
          ? new Response('', { status: 429 })
          : new Response(parallelReply, { status: 200, headers: { 'content-type': 'application/json' } }),
      ),
    );
    const entries = [entry('exa'), entry('parallel')];
    let clock = 1_000_000;
    const now = () => clock;

    const first = await runSearchChain(QUERY, entries, undefined, now);
    expect(first.served?.label).toBe('Parallel');
    expect(first.attempts.map(({ label, outcome }) => ({ label, outcome }))).toEqual([
      { label: 'Exa', outcome: 'rate_limited' },
      { label: 'Parallel', outcome: 'answered' },
    ]);

    requestPinnedMock.mockClear();
    clock += 10_000;
    const second = await runSearchChain(QUERY, entries, undefined, now);
    expect(second.attempts[0]).toMatchObject({ label: 'Exa', outcome: 'passed_over' });
    expect(hosts()).toEqual(['search.parallel.ai']);

    clearSearchPassOver('exa');
    requestPinnedMock.mockClear();
    await runSearchChain(QUERY, entries, undefined, now);
    expect(hosts()[0]).toBe('mcp.exa.ai');
  });

  it('does not call a key-required service that has no key', async () => {
    const chain = await runSearchChain(QUERY, [entry('tavily')]);

    expect(chain.results).toEqual([]);
    expect(chain.attempts).toMatchObject([{ label: 'Tavily', outcome: 'key_missing' }]);
    expect(requestPinnedMock).not.toHaveBeenCalled();
  });

  it('explains every failure when no service could search', async () => {
    requestPinnedMock.mockRejectedValue(new Error('connection reset'));

    const chain = await runSearchChain(QUERY, [entry('exa'), entry('parallel'), entry('tavily')]);

    expect(chain.results).toEqual([]);
    const message = searchUnavailableError(QUERY, chain.attempts).message;
    expect(message).toContain('Exa: unavailable');
    expect(message).toContain('Parallel: unavailable');
    expect(message).toContain('Tavily: needs a key');
  });
});
