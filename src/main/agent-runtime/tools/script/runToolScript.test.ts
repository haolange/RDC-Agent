import { describe, expect, it, vi } from 'vitest';
import { formatToolScriptResult } from '../primitives/ToolScriptTool';
import { runToolScript, type ToolScriptRun } from './runToolScript';
import type { NestedToolOutcome } from '../../agent/AgentTool';

vi.mock('../../../runtime/LifecycleLedger', () => ({ lifecycleLedger: { record: vi.fn() } }));

const ok = (text: string): NestedToolOutcome => ({ ok: true, value: { text, data: null, evidence: null } });
const echo: ToolScriptRun['call'] = async (_tool, args) => ok(JSON.stringify(args));

const deferred = () => {
  let resolve!: (value: NestedToolOutcome) => void;
  const promise = new Promise<NestedToolOutcome>((done) => (resolve = done));
  return { promise, resolve };
};

describe('runToolScript', () => {
  it('returns a list of records one per line and everything else on one line', async () => {
    const returned = async (code: string) => (await runToolScript({ code, call: echo })).returnJson;
    expect(await returned('return [{ id: 1, hits: [2, 3] }, undefined, { id: 4 }];')).toBe(
      '[{"id":1,"hits":[2,3]},\nnull,\n{"id":4}]',
    );
    expect(await returned('return { ids: [1, 2] };')).toBe('{"ids":[1,2]}');
    expect(await returned('return [1, 2];')).toBe('[1,2]');
    expect(await returned('')).toBeUndefined();
  });

  it('runs top-level await and return, with only the two globals', async () => {
    const outcome = await runToolScript({
      code: `const r = await tools.call('echo', { n: 2 });
print('got', JSON.parse(r.text), r.data);
return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof tools.call, typeof print];`,
      call: echo,
    });
    expect(outcome.failure).toBeUndefined();
    expect(outcome.printed).toEqual(['got {"n":2} null']);
    expect(JSON.parse(outcome.returnJson!)).toEqual([
      'undefined',
      'undefined',
      'undefined',
      'undefined',
      'function',
      'function',
    ]);
    expect(outcome).toMatchObject({ calls: 1, failedCalls: 0, pendingAtEnd: [] });
  });

  it('interrupts an infinite loop at the CPU limit, not counting time spent awaiting tools', async () => {
    const outcome = await runToolScript({
      code: `await tools.call('slow', {});\nprint('before');\nfor (;;) {}`,
      call: async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return ok('');
      },
      limits: { cpuMs: 300 },
    });
    expect(outcome.failure?.code).toBe('TOOL_SCRIPT_CPU_LIMIT');
    expect(outcome.printed).toEqual(['before']);
  });

  it('stops a script that exhausts the VM memory', async () => {
    const outcome = await runToolScript({
      code: `const all = [];\nfor (;;) all.push('x'.repeat(1 << 20) + all.length);`,
      call: echo,
    });
    expect(outcome.failure?.code).toBe('TOOL_SCRIPT_MEMORY_LIMIT');
  });

  it('counts typed arrays against the VM memory, and lets a script catch the failure', async () => {
    const outcome = await runToolScript({
      code: `const kept = [];
let count = 0;
try {
  for (;; count++) kept.push(new Uint8Array(1 << 20).fill(1));
} catch {
  kept.length = 0;
}
return count;`,
      call: echo,
      limits: { memoryBytes: 64 << 20 },
    });
    expect(outcome.failure).toBeUndefined();
    expect(Number(outcome.returnJson)).toBeGreaterThan(30);
    expect(Number(outcome.returnJson)).toBeLessThan(64);
  });

  it('takes a thrown null for what it is', async () => {
    const outcome = await runToolScript({ code: `throw null;`, call: echo });
    expect(outcome.failure).toMatchObject({ code: 'TOOL_SCRIPT_ERROR', message: 'null' });
  });

  it('does not count output it refused', async () => {
    const outcome = await runToolScript({
      code: `try { print('x'.repeat(2000)) } catch { print('too long') }\nreturn 'done';`,
      call: echo,
      limits: { maxOutputBytes: 1_000 },
    });
    expect(outcome).toMatchObject({ printed: ['too long'], returnJson: '"done"' });
    expect(outcome.failure).toBeUndefined();
  });

  it('stops the sandbox at the CPU limit while a call is still running', async () => {
    const gate = deferred();
    const before = process.cpuUsage();
    const running = runToolScript({
      code: `tools.call('slow', {});\n/^(a+)+$/.test('a'.repeat(40) + '!');`,
      call: () => gate.promise,
      limits: { cpuMs: 200 },
    });
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const busyMs = process.cpuUsage(before).user / 1000;
    gate.resolve(ok('done'));
    const outcome = await running;
    expect(outcome.failure?.code).toBe('TOOL_SCRIPT_CPU_LIMIT');
    // The limit plus the host's grace, not the whole five seconds the call took.
    expect(busyMs).toBeLessThan(4_000);
  });

  it('starts none of the queued calls once the script has failed', async () => {
    const call = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return ok('');
    });
    const outcome = await runToolScript({
      code: `for (let i = 0; i < 20; i++) tools.call('t', { i });\nthrow new Error('stop');`,
      call,
    });
    expect(outcome.failure?.message).toBe('stop');
    expect(call).toHaveBeenCalledTimes(8);
  });

  it('refuses calls past the cap with its own code, which the script may catch', async () => {
    const call = vi.fn(echo);
    const code = `for (let i = 0; i < 5; i++) await tools.call('echo', { i });`;
    const uncaught = await runToolScript({ code, call, limits: { maxCalls: 3 } });
    expect(uncaught.failure).toMatchObject({ code: 'TOOL_SCRIPT_CALL_LIMIT', line: 1 });
    expect(uncaught).toMatchObject({ calls: 3, failedCalls: 1 });
    expect(call).toHaveBeenCalledTimes(3);
  });

  it('rejects one oversized nested result without sending it into the VM', async () => {
    const outcome = await runToolScript({
      code: `try { await tools.call('big', {}) } catch (error) { return error.code }`,
      call: async () => ok('x'.repeat(2_000)),
      limits: { maxResultBytes: 1_000 },
    });
    expect(JSON.parse(outcome.returnJson!)).toBe('TOOL_SCRIPT_RESULT_TOO_LARGE');
    expect(outcome.failedCalls).toBe(1);
  });

  it('bounds calls in flight', async () => {
    let running = 0;
    let peak = 0;
    const outcome = await runToolScript({
      code: `await Promise.all(Array.from({ length: 20 }, (_, i) => tools.call('t', { i })));`,
      call: async () => {
        peak = Math.max(peak, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return ok('');
      },
    });
    expect(outcome.calls).toBe(20);
    expect(peak).toBe(8);
  });

  it('reports the line in the model code for a thrown error and for a failed call', async () => {
    const thrown = await runToolScript({ code: `print('a');\nconst x = 1;\nnull.foo;`, call: echo });
    expect(thrown.failure).toMatchObject({ code: 'TOOL_SCRIPT_ERROR', line: 3 });
    expect(formatToolScriptResult(thrown)).toMatch(/^Script failed at line 3: TOOL_SCRIPT_ERROR: TypeError.*\na\n\[0 /);
    const denied = await runToolScript({
      code: `const a = 1;\nawait tools.call('shell', {});`,
      call: async () => ({ ok: false, code: 'TOOL_PERMISSION_DENIED', message: 'denied' }),
    });
    expect(denied.failure).toMatchObject({ line: 2, message: 'TOOL_PERMISSION_DENIED: denied' });
  });

  it('waits for a forgotten await and says so', async () => {
    const gate = deferred();
    let settled = false;
    const running = runToolScript({
      code: `tools.call('gpu', {});\nreturn 1;`,
      call: () => gate.promise,
    });
    void running.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(settled).toBe(false);
    gate.resolve(ok('done'));
    const outcome = await running;
    expect(outcome.pendingAtEnd).toEqual(['gpu']);
    expect(formatToolScriptResult(outcome)).toContain('still running when the script ended (gpu)');
  });

  it('on cancellation starts nothing more and ends only after the running call has settled', async () => {
    const controller = new AbortController();
    const restore = deferred();
    const call = vi.fn<ToolScriptRun['call']>(() => restore.promise);
    let settled = false;
    const running = runToolScript({
      code: `await Promise.all(Array.from({ length: 12 }, () => tools.call('gpu', {})));`,
      call,
      signal: controller.signal,
    });
    void running.then(() => (settled = true));
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(8));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    restore.resolve({ ok: false, code: 'TOOL_CANCELLED', message: 'cancelled' });
    const outcome = await running;
    expect(outcome.failure?.code).toBe('TOOL_CANCELLED');
    expect(call).toHaveBeenCalledTimes(8);
  });
});
