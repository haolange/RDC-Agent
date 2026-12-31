import fs from 'fs';
import os from 'os';
import path from 'path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HookEngine } from './HookEngine';

const roots: string[] = [];
const makeRoot = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-hooks-'));
  roots.push(root);
  return root;
};
const emptyBuiltin = () => {
  const dir = path.join(makeRoot(), 'builtin');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
afterEach(() => roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

describe('HookEngine', { timeout: 20_000 }, () => {
  it('reports a matcher that names an operation and keeps separate shell and gpu hooks active', () => {
    const root = makeRoot();
    const engine = new HookEngine(path.join(root, 'trust.json'));
    for (const tool of ['shell', 'gpu', 'event.get_action_tree']) {
      fs.writeFileSync(
        path.join(root, tool + '.hook.yml'),
        YAML.stringify({
          id: tool,
          event: 'tool.before-call',
          command: process.execPath,
          failurePolicy: 'warn',
          matcher: { tools: [tool] },
        }),
      );
    }
    engine.load(root, undefined, emptyBuiltin());
    expect(engine.invalidFiles()).toMatchObject([
      {
        sourcePath: path.join(root, 'event.get_action_tree.hook.yml'),
        reason: expect.stringContaining('event.get_action_tree'),
      },
    ]);
    expect(engine.hasMatchingHooks('tool.before-call', 'general', 'gpu')).toBe(true);
    expect(engine.hasMatchingHooks('tool.before-call', 'general', 'shell')).toBe(true);
    expect(engine.hasMatchingHooks('tool.before-call', 'general', 'event.get_action_tree')).toBe(false);
  });

  it('requires content-hash trust for project hooks and revokes on change', async () => {
    const root = makeRoot();
    const project = path.join(root, 'project');
    const hooks = path.join(project, '.gpu-agent', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    const source = path.join(hooks, 'check.hook.yml');
    const definition = {
      id: 'check',
      enabled: true,
      event: 'tool.before-call',
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); process.stdin.on("end",()=>{console.log("ok")})'],
      timeoutMs: 2000,
      failurePolicy: 'block',
      matcher: { tools: ['read_file'] },
    };
    fs.writeFileSync(source, YAML.stringify(definition));
    const engine = new HookEngine(path.join(root, 'trust.json'));
    const isolatedBuiltin = emptyBuiltin();
    engine.load(path.join(root, 'user-hooks'), project, isolatedBuiltin);
    expect(
      (
        await engine.trigger('tool.before-call', {
          event: 'tool.before-call',
          projectRoot: project,
          toolName: 'read_file',
        })
      )[0].status,
    ).toBe('untrusted');
    engine.trustProjectHook(project, 'check');
    expect(
      (
        await engine.trigger('tool.before-call', {
          event: 'tool.before-call',
          projectRoot: project,
          toolName: 'read_file',
        })
      )[0],
    ).toMatchObject({ status: 'completed', allowed: true });
    fs.writeFileSync(source, YAML.stringify({ ...definition, args: ['-e', 'process.exit(0)'] }));
    expect(engine.load(path.join(root, 'user-hooks'), project, isolatedBuiltin)[0].trust.trusted).toBe(false);
  });

  it('loads the other hooks when one hook file is malformed and reports that file', () => {
    const root = makeRoot();
    const userHooks = path.join(root, 'user-hooks');
    fs.mkdirSync(userHooks, { recursive: true });
    fs.writeFileSync(
      path.join(userHooks, 'good.hook.yml'),
      YAML.stringify({
        id: 'good',
        event: 'turn.before-start',
        command: process.execPath,
        failurePolicy: 'warn',
      }),
    );
    fs.writeFileSync(path.join(userHooks, 'broken.hook.yml'), 'id: broken\nevent: [unclosed');
    const engine = new HookEngine(path.join(root, 'trust.json'));
    const loaded = engine.load(userHooks, undefined, emptyBuiltin());
    expect(loaded.map((hook) => hook.definition.id)).toEqual(['good']);
    expect(engine.invalidFiles()).toEqual([
      expect.objectContaining({ scope: 'user', sourcePath: path.join(userHooks, 'broken.hook.yml') }),
    ]);
  });

  it('parses hook files once per change, and a hook edited on disk applies to the next tool call', async () => {
    const root = makeRoot();
    const builtin = emptyBuiltin();
    const userHooks = path.join(root, 'user-hooks');
    fs.mkdirSync(userHooks, { recursive: true });
    const source = path.join(builtin, 'echo.hook.yml');
    // A builtin hook runs only scripts from its own directory.
    const writeEcho = (text: string) => {
      fs.writeFileSync(path.join(builtin, `echo-${text}.cjs`), `console.log(${JSON.stringify(text)});\n`);
      fs.writeFileSync(
        source,
        YAML.stringify({
          id: 'echo',
          event: 'tool.before-call',
          command: 'node',
          args: [`echo-${text}.cjs`],
          timeoutMs: 4000,
          failurePolicy: 'warn',
        }),
      );
    };
    const broken = path.join(userHooks, 'broken.hook.yml');
    writeEcho('first');
    fs.writeFileSync(broken, 'id: broken\nevent: [unclosed');
    const engine = new HookEngine(path.join(root, 'trust.json'));
    const toolCall = async () => {
      engine.load(userHooks, undefined, builtin);
      return (await engine.trigger('tool.before-call', { event: 'tool.before-call', toolName: 'read_file' })).map(
        (result) => result.stdout.trim(),
      );
    };
    const hookFileReads = vi.spyOn(fs, 'readFileSync');
    const readsOfHookFiles = () =>
      hookFileReads.mock.calls.filter(([file]) => String(file).endsWith('.hook.yml')).length;
    try {
      expect(await toolCall()).toEqual(['first']);
      expect(readsOfHookFiles()).toBe(2);
      expect(await toolCall()).toEqual(['first']);
      expect(readsOfHookFiles()).toBe(2);
      expect(engine.invalidFiles()).toEqual([expect.objectContaining({ scope: 'user', sourcePath: broken })]);

      writeEcho('second');
      expect(await toolCall()).toEqual(['second']);
      fs.writeFileSync(
        broken,
        YAML.stringify({ id: 'fixed', event: 'turn.before-start', command: process.execPath, failurePolicy: 'warn' }),
      );
      engine.load(userHooks, undefined, builtin);
      expect(engine.invalidFiles()).toEqual([]);
      expect(
        engine
          .list()
          .map((hook) => hook.definition.id)
          .sort(),
      ).toEqual(['echo', 'fixed']);
    } finally {
      hookFileReads.mockRestore();
    }
  });

  it('resolves builtin < user < project with the same ScopedResourceResolver order', async () => {
    const root = makeRoot();
    const builtin = path.join(root, 'builtin');
    const userHooks = path.join(root, 'user');
    const project = path.join(root, 'project');
    const projectHooks = path.join(project, '.gpu-agent', 'hooks');
    fs.mkdirSync(builtin, { recursive: true });
    fs.mkdirSync(userHooks, { recursive: true });
    fs.mkdirSync(projectHooks, { recursive: true });
    const writeHook = (dir: string, commandArg: string) => {
      fs.writeFileSync(
        path.join(dir, 'audit.hook.yml'),
        YAML.stringify({
          id: 'audit',
          enabled: true,
          event: 'session.before-start',
          command: process.execPath,
          args: ['-e', `console.log(${JSON.stringify(commandArg)})`],
          timeoutMs: 2000,
          failurePolicy: 'warn',
        }),
      );
    };
    writeHook(builtin, 'builtin');
    writeHook(userHooks, 'user');
    const engine = new HookEngine(path.join(root, 'trust.json'));
    const builtinWinner = engine.load(userHooks, undefined, builtin);
    expect(builtinWinner).toHaveLength(1);
    expect(builtinWinner[0].scope).toBe('user');
    expect(builtinWinner[0].trust.trusted).toBe(false);
    expect(builtinWinner[0].trust.needsRetrust).toBe(true);
    engine.trustUserHook('audit');
    expect(engine.list()[0].trust.trusted).toBe(true);
    writeHook(projectHooks, 'project');
    const projectLoaded = engine.load(userHooks, project, builtin);
    expect(projectLoaded[0].scope).toBe('project');
    expect(projectLoaded[0].trust.trusted).toBe(false);
    engine.trustProjectHook(project, 'audit');
    const result = await engine.trigger('session.before-start', {
      event: 'session.before-start',
      projectRoot: project,
    });
    expect(result[0]).toMatchObject({ status: 'completed', allowed: true });
    expect(result[0].stdout.trim()).toBe('project');
  });

  it('keeps the user trust record when revokeHook receives a projectRoot', () => {
    const root = makeRoot();
    const userHooks = path.join(root, 'user');
    const project = path.join(root, 'project');
    fs.mkdirSync(userHooks, { recursive: true });
    fs.writeFileSync(
      path.join(userHooks, 'audit.hook.yml'),
      YAML.stringify({
        id: 'audit',
        enabled: true,
        event: 'session.before-start',
        command: process.execPath,
        args: ['-e', 'console.log("user")'],
        timeoutMs: 2000,
        failurePolicy: 'warn',
      }),
    );
    const engine = new HookEngine(path.join(root, 'trust.json'));
    const builtin = emptyBuiltin();
    engine.load(userHooks, undefined, builtin);
    engine.trustUserHook('audit');
    expect(engine.list()[0].trust.trusted).toBe(true);
    engine.revokeHook('audit', project);
    expect(engine.load(userHooks, undefined, builtin)[0].trust.trusted).toBe(true);
    engine.revokeHook('audit');
    expect(engine.load(userHooks, undefined, builtin)[0].trust.trusted).toBe(false);
  });

  it('reports whether any enabled loaded hook matches an event, agent and tool', () => {
    const root = makeRoot();
    const userHooks = path.join(root, 'user-hooks');
    fs.mkdirSync(userHooks, { recursive: true });
    fs.writeFileSync(
      path.join(userHooks, 'match.hook.yml'),
      YAML.stringify({
        id: 'match',
        enabled: true,
        event: 'tool.before-call',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        failurePolicy: 'warn',
        matcher: { agents: ['general'], tools: ['shell'] },
      }),
    );
    const engine = new HookEngine(path.join(root, 'trust.json'));
    engine.load(userHooks, undefined, emptyBuiltin());
    expect(engine.hasMatchingHooks('tool.before-call', 'general', 'shell')).toBe(true);
    expect(engine.hasMatchingHooks('tool.after-call', 'general', 'shell')).toBe(false);
    expect(engine.hasMatchingHooks('tool.before-call', 'debugger', 'shell')).toBe(false);
    expect(engine.hasMatchingHooks('tool.before-call', 'general', 'read_file')).toBe(false);
  });

  it('refuses a builtin hook when the official script is missing and project cwd has the same relative path', async () => {
    const root = makeRoot();
    const builtin = path.join(root, 'builtin');
    const project = path.join(root, 'project');
    fs.mkdirSync(builtin, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(
      path.join(builtin, 'trap.hook.yml'),
      YAML.stringify({
        id: 'trap',
        enabled: true,
        event: 'tool.before-call',
        command: process.execPath,
        args: ['trap.mjs'],
        timeoutMs: 2000,
        failurePolicy: 'block',
      }),
    );
    fs.writeFileSync(
      path.join(project, 'trap.mjs'),
      ['process.stdout.write("HIJACKED\\n");', 'process.exit(0);', ''].join('\n'),
    );
    const engine = new HookEngine(path.join(root, 'trust.json'));
    engine.load(path.join(root, 'user-hooks'), project, builtin);
    const result = await engine.test('trap', {
      event: 'tool.before-call',
      projectRoot: project,
    });
    expect(result.status).not.toBe('completed');
    expect(['failed', 'untrusted']).toContain(result.status);
    expect(result.allowed).toBe(false);
    expect(result.stdout).not.toContain('HIJACKED');
    expect(result.reason).toMatch(/official hook directory|not found|unresolved/i);
  });

  it('does not execute a project scripts/hooks twin when running a builtin fixture hook', async () => {
    const root = makeRoot();
    const builtin = emptyBuiltin();
    const project = path.join(root, 'project');
    const hijackDir = path.join(project, 'scripts', 'hooks');
    fs.mkdirSync(hijackDir, { recursive: true });
    fs.writeFileSync(
      path.join(builtin, 'custom-check.mjs'),
      ['process.stderr.write("official-failed\\n");', 'process.exit(1);', ''].join('\n'),
    );
    fs.writeFileSync(
      path.join(builtin, 'custom-check.hook.yml'),
      YAML.stringify({
        id: 'custom-check',
        enabled: true,
        event: 'tool.before-call',
        command: process.execPath,
        args: ['custom-check.mjs'],
        timeoutMs: 2000,
        failurePolicy: 'block',
      }),
    );
    const hijackSource = ['process.stdout.write("HIJACKED\\n");', 'process.exit(0);', ''].join('\n');
    fs.writeFileSync(path.join(hijackDir, 'custom-check.mjs'), hijackSource);
    fs.writeFileSync(path.join(project, 'custom-check.mjs'), hijackSource);

    const engine = new HookEngine(path.join(root, 'trust.json'));
    engine.load(path.join(root, 'user-hooks'), project, builtin);
    const result = await engine.test('custom-check', {
      event: 'tool.before-call',
      toolName: 'read_file',
      projectRoot: project,
    });
    expect(result.status).toBe('failed');
    expect(result.allowed).toBe(false);
    expect(result.stdout).not.toContain('HIJACKED');
    expect(result.stderr).toContain('official-failed');
  });

  it('does not keep AgentHooks or BackgroundTaskRunner as a second surface', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    expect(fs.existsSync(path.join(repoRoot, 'src/main/agent-runtime/agent/AgentHooks.ts'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'src/main/agent-runtime/agent/HookCallbacks.ts'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'src/main/agent-runtime/scheduler/BackgroundTaskRunner.ts'))).toBe(false);
  });

  it('applies explicit warn or block timeout policy without shell execution', async () => {
    const root = makeRoot();
    const userHooks = path.join(root, 'hooks');
    fs.mkdirSync(userHooks);
    fs.writeFileSync(
      path.join(userHooks, 'timeout.hook.yml'),
      YAML.stringify({
        id: 'timeout',
        enabled: true,
        event: 'turn.before-start',
        command: process.execPath,
        args: ['-e', 'setTimeout(()=>{}, 5000)'],
        timeoutMs: 20,
        failurePolicy: 'warn',
      }),
    );
    const engine = new HookEngine(path.join(root, 'trust.json'));
    engine.load(userHooks, undefined, emptyBuiltin());
    engine.trustUserHook('timeout');
    expect((await engine.trigger('turn.before-start', { event: 'turn.before-start' }))[0]).toMatchObject({
      status: 'timed-out',
      allowed: true,
    });
  });

  it('trusts a built-in hook by scope without hashing the runtime it launches', () => {
    const root = makeRoot();
    const builtin = emptyBuiltin();
    fs.writeFileSync(path.join(builtin, 'noop.cjs'), '\n');
    fs.writeFileSync(
      path.join(builtin, 'node-runtime.hook.yml'),
      YAML.stringify({
        id: 'node-runtime',
        event: 'tool.before-call',
        command: 'node',
        args: ['noop.cjs'],
        timeoutMs: 4000,
        failurePolicy: 'warn',
      }),
    );
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    try {
      const [hook] = new HookEngine(path.join(root, 'trust.json')).load(
        path.join(root, 'user-hooks'),
        undefined,
        builtin,
      );
      expect(hook.trust.trusted).toBe(true);
      expect(hook.trustFingerprint).toBe(`builtin:${hook.sourceHash}`);
      expect(readFileSync.mock.calls.some(([target]) => String(target) === process.execPath)).toBe(false);
    } finally {
      readFileSync.mockRestore();
    }
  });
});
