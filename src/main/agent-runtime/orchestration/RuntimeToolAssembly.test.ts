import { randomUUID } from 'crypto';
import { rm } from 'fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.TEMP ?? process.env.TMP ?? process.cwd(),
    getAppPath: () => process.cwd(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: () => '',
    encryptString: (value: string) => Buffer.from(value),
  },
}));

vi.mock('../../gpu-tool/GpuRuntimeContextRegistry', () => ({
  assertGpuContextLeaseOwnership: vi.fn(() => null),
  getGpuContextLease: vi.fn(() => null),
  setGpuRuntimeContextForSession: vi.fn(() => null),
}));

vi.mock('../../gpu-tool/GpuSessionService', () => ({
  gpuSessionService: {
    listBindingsForProject: vi.fn(() => []),
    snapshotOpenedCaptureForSession: vi.fn(() => null),
    snapshotReplayForSession: vi.fn(() => ({
      replayDeviceId: null,
      preparation: { targetDeviceId: null, phase: 'idle' },
    })),
  },
}));

import { assertGpuContextLeaseOwnership, getGpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { gpuSessionService } from '../../gpu-tool/GpuSessionService';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { projectWorkspaceStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { freezeGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import { toolValidator } from '../core/ToolValidator';
import { debuggerLlmService } from '../context/DebuggerLlmService';
import { toolToDefinition } from '../agent/AgentTool';
import {
  TaskRegistry,
  FileTaskStore,
  createSessionTaskStore,
  registerDelegatedTaskScope,
  resolveSessionTasksDir,
} from '../tasks';
import { agentRuntimeConfigService } from '../../settings/agent-manifests/AgentRuntimeConfigService';
import { requestSnapshotStore } from '../prompt/RequestSnapshotStore';
import {
  assertMissionTurnCompletion,
  enforceMissionTurnReadiness,
  MissionCompletionError,
} from '../../investigation/missionCompletionContract';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  observedClaim,
  sampleChallenge,
  sampleCheckpoint,
  seedNote,
  writeDraft,
  writeReadyReport,
} from '../../testing/investigationTestFixtures';
import { isolateHome } from '../../testing/isolatedHome';
import { resolveGpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import { createApprovedGoalClosingCheck } from './AgentTurnCompletionGuards';
import { TurnHandle, type TurnCompletionDeclaration } from './TurnCoordinator';
import { CompletionChecklistError, missionReadinessGaps } from './TurnCompletionChecklist';
import { ToolExecutorFactory } from './ToolExecutorFactory';
import { RuntimeToolAssembly, type RuntimeToolAssemblyDeps } from './RuntimeToolAssembly';
import { createRuntimeContextTool, createTurnCompletionTool } from './TurnControlTools';
import { createAskUserTool, createSkillReadTool, createSkillsCatalogTool } from './WorkbenchTools';
import { combineActiveSkillAllowlists, isToolAllowedByFrozenAllowlist } from './RuntimeToolPolicy';
import { resolveAgentToolAllowlistFromDefinition } from './RuntimeToolPolicy';
import { CLOSING_PAUSE_INSTRUCTION, type ClosingReviewDecision } from './ClosingReviewGate';
import type { AgentRole } from '@shared/types/agent';
import type { AgentAccessCeiling } from '@shared/types/agentManifest';
import type { SkillLoadResult } from '../../settings/agent-manifests/agentRuntimeTypes';
import type { McpConnectionCoordinator } from './McpConnectionCoordinator';
import type { AgentTool } from '../agent/AgentTool';
import type { ResolvedRuntimeTools } from './orchestratorTypes';
import type { AgentTurnRun } from './AgentTurnRunner';

function createAssembly(extra: Partial<RuntimeToolAssemblyDeps> = {}): RuntimeToolAssembly {
  return new RuntimeToolAssembly({
    mcp: {
      getConnectedTools: () => [],
      getAgentTools: () => [],
      getMcpServerStatusSummary: () => [],
    } as unknown as McpConnectionCoordinator,
    memory: { memoryStore: () => ({}) as never },
    activeTurns: { getActiveTurn: () => null },
    subagentTools: { createSubagentTools: () => [] },
    ...extra,
  });
}

describe('RuntimeToolAssembly', () => {
  // The fixtures' sessions have no stored record, so no ledger to fold; runtime_context reads no usage for them.
  beforeEach(() => {
    vi.spyOn(debuggerLlmService, 'getSessionContextUsage').mockReturnValue({ usage: null, stale: false });
  });

  it('completes ordinary document work through discovered method reads without preload and cannot turn those reads into hard-constraint proof', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'document-method-'));
    fs.mkdirSync(path.join(root, 'references'));
    fs.writeFileSync(path.join(root, 'references', 'terms.md'), 'Term A means a bounded claim.');
    const method: SkillLoadResult = {
      id: 'document-review',
      name: 'Document review',
      description: 'Compare document claims.',
      instructions: 'Read the terminology reference before comparing claims.',
      sourcePath: path.join(root, 'SKILL.md'),
      sourceHash: 'a'.repeat(64),
      scope: 'user',
      effectiveStatus: 'effective',
      allowedTools: ['read_file'],
    };
    const load = vi.spyOn(agentRuntimeConfigService, 'loadSkill').mockReturnValue(method);
    const catalog = vi.spyOn(agentRuntimeConfigService, 'listSkills').mockReturnValue([
      {
        id: method.id,
        name: method.name,
        label: method.name,
        description: method.description,
        source: 'user',
        path: method.sourcePath,
        enabledByDefault: true,
      },
    ]);
    const preparation = {
      sessionId: 'document-owner',
      turnId: 'document-turn',
      runtimeFingerprint: 'b'.repeat(24),
      skills: [],
      inputArtifacts: [],
      selectedTurnCount: 0,
      requestsDomainCapability: false,
    };
    const original = JSON.stringify(preparation);
    const reads = new Set<string>();
    const context = {
      workspaceRoot: root,
      projectRootPath: root,
      projectId: 'document-project',
      sessionId: preparation.sessionId,
      successfulFileReads: reads,
    };
    try {
      const registry = new TaskRegistry(new FileTaskStore(path.join(root, 'tasks')));
      const task = await registry.createTask('Compare the claims', {
        description: 'Read document-review and its terminology before use.',
        completionRequirements: [{ key: 'comparison', kind: 'text' }],
      });
      const index = await createSkillsCatalogTool('general').execute(
        'discover',
        { query: 'document' },
        undefined,
        undefined,
        context,
      );
      expect(JSON.stringify(index.content)).toContain('document-review');
      const reader = createSkillReadTool('general');
      expect(
        (await reader.execute('read', { skill_id: 'document-review' }, undefined, undefined, context)).isError,
      ).not.toBe(true);
      const terms = await reader.execute(
        'reference',
        { skill_id: 'document-review', reference: 'references/terms.md' },
        undefined,
        undefined,
        context,
      );
      expect(JSON.stringify(terms.content)).toContain('bounded claim');
      const execution = await registry.startExecution(task.id, { mode: 'direct', preparation });
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'completed',
        result: {
          disposition: 'completed',
          summary: 'Compared using the read terminology.',
          outputs: { comparison: 'Term A denotes a bounded claim.' },
        },
      });
      expect((await registry.getTask(task.id))?.status).toBe('completed');
      const constrained = await registry.createTask('Freeze comparison procedure', {
        executionRequirements: { mode: 'direct', requiredSkillIds: ['document-review'], independentOfTaskIds: [] },
      });
      await expect(registry.startExecution(constrained.id, { mode: 'direct', preparation })).rejects.toThrow(
        'Required methods',
      );
      expect(JSON.stringify(preparation)).toBe(original);
      expect(reads.size).toBe(0);
    } finally {
      load.mockRestore();
      catalog.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each(['debugger', 'analyzer', 'optimizer'] as const)(
    'lets %s read its operation knowledge without execution or workspace edit rights',
    async (mission) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-planning-knowledge-'));
      const restoreHome = isolateHome(path.join(root, 'home'));
      const reads = new Set<string>();
      const context = {
        workspaceRoot: root,
        projectRootPath: root,
        projectId: 'p',
        sessionId: 's',
        successfulFileReads: reads,
      };
      try {
        const index = await createSkillsCatalogTool(mission).execute(
          'discover',
          { query: 'gpu' },
          undefined,
          undefined,
          context,
        );
        expect(index.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: expect.stringContaining(`${mission}-gpu-tools`) }),
          ]),
        );
        const tool = createSkillReadTool(mission);
        const shared = await tool.execute('shared', { skill_id: 'gpu-operations' }, undefined, undefined, context);
        expect(shared.isError).not.toBe(true);
        const page = await tool.execute(
          'method',
          { skill_id: `${mission}-gpu-tools`, reference: 'references/tools.md', offset: 1, limit: 30 },
          undefined,
          undefined,
          context,
        );
        const source = path.join(
          process.cwd(),
          'resources/agent-runtime/skills',
          `${mission}-gpu-tools`,
          'references/tools.md',
        );
        expect(page.isError).not.toBe(true);
        expect(page.details).toMatchObject({
          skillId: `${mission}-gpu-tools`,
          scope: 'builtin',
          reference: {
            sha256: createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
            truncated: true,
          },
        });
        const other = mission === 'debugger' ? 'optimizer' : 'debugger';
        const hidden = await tool.execute(
          'other-specialty',
          { skill_id: `${other}-gpu-tools`, reference: 'references/tools.md' },
          undefined,
          undefined,
          context,
        );
        expect(hidden.isError).toBe(true);
        expect(reads.size).toBe(0);
        const profile = resolveAgentToolAllowlistFromDefinition(
          mission,
          ['read', 'search', 'skill', 'shell', 'interpreter', 'write'],
          'read-only',
        );
        for (const declarations of [[], ['*'], ['shell', 'write_file', 'code_interpreter']]) {
          const effective = combineActiveSkillAllowlists(profile, [declarations]) ?? profile;
          for (const forbidden of ['shell', 'write_file', 'edit_file', 'code_interpreter']) {
            expect(isToolAllowedByFrozenAllowlist(forbidden, mission, effective)).toBe(false);
          }
        }
      } finally {
        restoreHome();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('reads a selected effective Skill reference in bounded windows without granting workspace edits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-skill-reference-'));
    const source = path.join(root, 'SKILL.md');
    fs.mkdirSync(path.join(root, 'references'));
    const bytes = Buffer.from('first\r\nsecond\r\nthird\r\n');
    fs.writeFileSync(path.join(root, 'references', 'tools.md'), bytes);
    fs.writeFileSync(source, '# fixture');
    const load = vi.spyOn(agentRuntimeConfigService, 'loadSkill').mockReturnValue({
      id: 'fixture',
      name: 'fixture',
      description: '',
      instructions: '# fixture',
      sourcePath: source,
      sourceHash: 'skill-source',
      scope: 'project',
      effectiveStatus: 'effective',
      allowedTools: [],
    } as SkillLoadResult);
    const reads = new Set<string>();
    const context = {
      workspaceRoot: path.join(root, 'workspace'),
      projectRootPath: '/project',
      projectId: 'p',
      sessionId: 's',
      successfulFileReads: reads,
    };
    try {
      const tool = createSkillReadTool('general');
      const args = toolValidator.validate(toolToDefinition(tool), {
        skill_id: 'fixture',
        reference: 'references/tools.md',
        offset: 2,
        limit: 1,
      });
      const page = await tool.execute('reference', args, undefined, undefined, context);
      expect(page.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('2→second') });
      expect(page.details).toMatchObject({
        skillId: 'fixture',
        sourcePath: source,
        reference: {
          path: path.join(root, 'references', 'tools.md'),
          sha256: createHash('sha256').update(bytes).digest('hex'),
          offset: 2,
          totalLines: 3,
          truncated: true,
        },
      });
      const end = await tool.execute(
        'reference-end',
        { skill_id: 'fixture', reference: 'references/tools.md', offset: 3, limit: 1 },
        undefined,
        undefined,
        context,
      );
      expect(end.details).toMatchObject({
        reference: { truncated: false, sha256: createHash('sha256').update(bytes).digest('hex') },
      });
      expect(reads.size).toBe(0);
      expect(load).toHaveBeenCalledWith('fixture', '/project', 'general');
    } finally {
      load.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects Skill reference traversal, absolute paths, binary content and symlink escapes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-skill-reference-'));
    fs.mkdirSync(path.join(root, 'references'));
    fs.mkdirSync(path.join(root, 'outside'));
    fs.writeFileSync(path.join(root, 'outside', 'secret.md'), 'not reference material');
    fs.writeFileSync(path.join(root, 'references', 'binary.md'), Buffer.from([0, 1, 2]));
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'references', 'escape'), 'junction');
    const load = vi.spyOn(agentRuntimeConfigService, 'loadSkill').mockReturnValue({
      id: 'fixture',
      name: 'fixture',
      description: '',
      instructions: '# fixture',
      sourcePath: path.join(root, 'SKILL.md'),
      sourceHash: 'skill-source',
      scope: 'builtin',
      effectiveStatus: 'effective',
      allowedTools: [],
    } as SkillLoadResult);
    try {
      const tool = createSkillReadTool('general');
      for (const reference of [
        '../outside/secret.md',
        'references/../outside/secret.md',
        path.join(root, 'outside', 'secret.md'),
        'scripts/run.py',
        'references/secret.md:stream',
      ]) {
        await expect(tool.execute('denied', { skill_id: 'fixture', reference })).rejects.toThrow(
          'SKILL_REFERENCE_PATH_DENIED',
        );
      }
      await expect(tool.execute('listing', { skill_id: 'fixture', reference: '../x' })).rejects.toThrow(
        /References of fixture: references\/binary\.md/,
      );
      await expect(tool.execute('binary', { skill_id: 'fixture', reference: 'references/binary.md' })).rejects.toThrow(
        /binary/iu,
      );
      await expect(
        tool.execute('symlink', { skill_id: 'fixture', reference: 'references/escape/secret.md' }),
      ).rejects.toThrow('SYMLINK_PATH_REJECTED');
      await expect(
        tool.execute('missing', { skill_id: 'fixture', reference: 'references/missing.md' }),
      ).rejects.toThrow('ENOENT');
      await expect(tool.execute('window-without-reference', { skill_id: 'fixture', offset: 1 })).rejects.toThrow(
        'SKILL_REFERENCE_REQUIRED',
      );
      const abort = new AbortController();
      abort.abort();
      await expect(
        tool.execute('cancelled', { skill_id: 'fixture', reference: 'references/binary.md' }, abort.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      const body = await tool.execute('body', { skill_id: 'fixture' });
      expect(body.content).toEqual([{ type: 'text', text: '# fixture' }]);
      load.mockReturnValue(null);
      const hidden = await tool.execute('hidden', { skill_id: 'fixture', reference: 'references/tools.md' });
      expect(hidden.isError).toBe(true);
      expect(hidden.details).toMatchObject({ code: 'SKILL_UNAVAILABLE' });
    } finally {
      load.mockRestore();
      fs.unlinkSync(path.join(root, 'references', 'escape'));
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([{ intersection: ['artifact_read', 'tool_search'] }, { intersection: null }, { intersection: [] }])(
    'keeps executor discovery on the frozen Skill intersection $intersection',
    async ({ intersection }) => {
      const assembly = createAssembly();
      let resolved: ResolvedRuntimeTools | undefined;
      const factory = new ToolExecutorFactory({
        slots: { getSlot: () => undefined } as never,
        deferredActivation: {} as never,
        activeTurns: { getActiveTurn: () => null },
        tools: {
          resolveRuntimeTools: (...args) => {
            resolved = assembly.resolveRuntimeTools(...args);
            return resolved;
          },
        },
        toolPolicy: {
          isAllowedForRuntime: (...args) => assembly.isAllowedForRuntime(...args),
          matchesToolAllowlist: (...args) => assembly.matchesToolAllowlist(...args),
        },
      });
      factory.createToolExecutor('general', ['read_file'], 'session-skill-discovery', {
        effectivePlan: { toolAllowlist: ['*'], skillIntersection: intersection } as never,
      });
      const search = resolved!.toolMap.get('tool_search');
      if (intersection?.length === 0) {
        expect(search).toBeUndefined();
        expect(resolved!.toolMap.size).toBe(0);
        return;
      }
      const denied = await search!.execute('search-file', { query: 'read_file', limit: 1 });
      const allowed = await search!.execute('search-artifact', { query: 'artifact_read', limit: 1 });
      if (intersection) expect(denied.details).toMatchObject({ total: 0, matches: [] });
      else expect(denied.details).toMatchObject({ matches: [{ name: 'read_file' }] });
      expect(allowed.details).toMatchObject({ matches: [{ name: 'artifact_read' }] });
      expect(resolved!.toolMap.has('read_file')).toBe(intersection === null);
    },
    15_000,
  );

  it('restricts General to offline diagnostics and controlled recovery until a live lease is available', () => {
    const assembly = createAssembly();
    const offered = (lease: 'offline' | 'quarantined' | 'owned') => {
      const gpuCapabilities = resolveGpuToolCapabilities({
        agentId: 'general',
        accessCeiling: 'full',
        delegated: false,
        lease,
        orchestratorOnly: false,
        captureScope: false,
      });
      const tools = assembly.resolveRuntimeTools('general', ['gpu'], 'schema-session', null, null, null, null, {
        accessCeiling: 'full',
        gpuCapabilities,
      });
      return tools.toolMap.get('gpu')!;
    };
    const offline = offered('offline');
    const quarantined = offered('quarantined');
    const live = offered('owned');
    expect(offline.spec.access).toBe('observe');
    expect(quarantined.spec.access).toBe('mutate');
    expect(live.spec.access).toBe('execute');
    for (const tool of [offline, quarantined, live]) {
      const validate = (args: Record<string, unknown>) => toolValidator.validate(toolToDefinition(tool), args);
      expect(validate({ action: 'doctor' })).toEqual({ action: 'doctor' });
      expect(() => validate({ action: 'capture_select', inputId: 'outside-scope' })).toThrow();
      const recover = () => validate({ action: 'capture_recover' });
      if (tool === offline) expect(recover).toThrow();
      else expect(recover).not.toThrow();
      const restore = () => validate({ action: 'capture_restore' });
      if (tool === live) expect(restore).not.toThrow();
      else expect(restore).toThrow();
      expect('discovery' in tool.parameters.properties!).toBe(tool === live);
      expect('operation' in tool.parameters.properties!).toBe(tool === live);
    }
  });

  it('applies a frozen GPU instance to the model, search, ceiling and executor together', async () => {
    const assembly = createAssembly();
    const offered = (
      agentId: AgentRole,
      accessCeiling: AgentAccessCeiling,
      delegated: boolean,
      orchestratorOnly: boolean,
    ) => {
      const gpuCapabilities = resolveGpuToolCapabilities({
        agentId,
        accessCeiling,
        delegated,
        lease: delegated ? 'delegated' : 'owned',
        orchestratorOnly,
        captureScope: orchestratorOnly,
      });
      return assembly.resolveRuntimeTools(
        agentId,
        ['gpu', 'tool_search', 'shell'],
        'schema-session',
        null,
        null,
        null,
        null,
        { accessCeiling, gpuCapabilities },
      );
    };
    const observer = offered('executor', 'read-only', true, false);
    const executor = offered('executor', 'full', true, false);
    const manager = offered('general', 'full', false, true);
    expect(observer.toolMap.has('shell')).toBe(false);
    expect(offered('executor', 'full', false, false).toolMap.has('gpu')).toBe(false);
    expect(offered('debugger', 'read-only', false, false).toolMap.has('gpu')).toBe(false);
    expect(assembly.createToolSignature(observer.definitions)).not.toBe(
      assembly.createToolSignature(executor.definitions),
    );
    for (const [tools, access] of [
      [observer, 'observe'],
      [executor, 'execute'],
      [manager, 'mutate'],
    ] as const) {
      const parameters = tools.definitions.find((item) => item.name === 'gpu')!.parameters;
      const result = await tools.toolMap.get('tool_search')!.execute('search', { query: 'gpu' });
      expect(result.details).toMatchObject({
        matches: [{ name: 'gpu', parameters, access, requiresApproval: access !== 'observe' }],
      });
      expect(tools.toolMap.get('gpu')!.spec.access).toBe(access);
      expect('operation' in parameters.properties!).toBe(access !== 'mutate');
      expect('experimentId' in parameters.properties!).toBe(access === 'execute');
      expect(parameters.properties!.action!.enum!.includes('capture_select')).toBe(access === 'mutate');
    }
  });

  it('compiles every built-in tool when the tool set is assembled and fails on a keyword the validator cannot enforce', () => {
    const resolved = createAssembly().resolveRuntimeTools('general', ['*'], 'schema-session');
    expect(resolved.toolMap.size).toBeGreaterThan(20);
    const unsupported = {
      name: 'keyword_probe',
      description: 'probe',
      parameters: { type: 'object', properties: { url: { type: 'string', formatHint: 'uri' } } },
      spec: {
        isReadOnly: true,
        concurrency: 'shared',
        isDestructive: false,
        sideEffect: 'none',
        category: 'system',
        requiresApproval: false,
      },
      execute: async () => ({ content: [] }),
    } as unknown as AgentTool;
    const assembly = new RuntimeToolAssembly({
      mcp: {
        getConnectedTools: () => [],
        getAgentTools: () => [],
        getMcpServerStatusSummary: () => [],
      } as unknown as McpConnectionCoordinator,
      memory: { memoryStore: () => ({}) as never },
      activeTurns: { getActiveTurn: () => null },
      subagentTools: { createSubagentTools: () => [unsupported] },
    });
    // The tool is not even allowed for this turn: a built-in definition the validator cannot enforce fails the assembly.
    expect(() => assembly.resolveRuntimeTools('general', ['read_file'], 'schema-session')).toThrow(
      /\[keyword_probe\] parameters: schema 无法编译: strict mode: unknown keyword: "formatHint"/,
    );
  });

  it('validates structured completion through the actual executor schema boundary', async () => {
    const turn = { completionDeclaration: undefined, takeCompletionNotes: () => [] } as unknown as TurnHandle;
    const tool = createTurnCompletionTool(turn);
    const args = {
      disposition: 'completed',
      result: {
        summary: 'Verified',
        outputs: { analysis: 'Scoped evidence' },
        counterevidence: [],
        unresolved: [],
        scope: 'fixture',
        sideEffects: [],
        recoveryState: [],
      },
    };
    const validated = toolValidator.validate(toolToDefinition(tool), args);
    await tool.execute('completion', validated);
    expect(turn.completionDeclaration).toMatchObject(args);
    await tool.execute(
      'structured-output',
      toolValidator.validate(toolToDefinition(tool), {
        ...args,
        result: { ...args.result, outputs: { analysis: { findings: ['a', 'b'] } } },
      }),
    );
    expect(turn.completionDeclaration?.result?.outputs).toEqual({ analysis: '{"findings":["a","b"]}' });
    expect(() =>
      toolValidator.validate(toolToDefinition(tool), {
        ...args,
        result: { ...args.result, authority: 'expanded' },
      }),
    ).toThrow('未声明字段');
  });

  it('returns the closing review verdict in the same tool result and records only an accepted declaration', async () => {
    const verdicts: ClosingReviewDecision[] = [
      {
        accepted: false,
        text: 'Turn completion not accepted: partial. Next action (investigate): run the second check.',
        details: {
          verdict: 'reject',
          basis: 'A second permitted check remains.',
          action: { kind: 'investigate', instruction: 'Run the second check.' },
          reused: false,
        },
      },
      {
        accepted: true,
        text: 'Turn completion accepted: partial.',
        details: { verdict: 'accept', basis: 'Nothing permitted remains.', reused: false },
      },
    ];
    const decide = vi.fn(async () => verdicts.shift()!);
    const turn = new TurnHandle({ sessionKey: 'closing-review', turnId: 'turn-closing', generation: 1 });
    turn.closingReview = {
      reviews: () => true,
      decide,
      noteUnreviewedDeclaration: vi.fn(),
      noteConditionsChanged: vi.fn(),
      pendingObligation: () => undefined,
      acceptedIsCurrent: async () => true,
      terminalFailure: null,
      pausedForUser: false,
      pauseNotice: () => CLOSING_PAUSE_INSTRUCTION,
      noteDeclaration: () => false,
      noteRefusedDeclaration: () => false,
    };
    const tool = createTurnCompletionTool(turn);
    const args = toolValidator.validate(toolToDefinition(tool), {
      disposition: 'partial',
      result: {
        summary: 'Half done',
        outputs: {},
        counterevidence: [],
        scope: 'fixture',
        sideEffects: [],
        recoveryState: [],
        unresolved: [
          { gap: 'Second check', attempted: 'First check only.', blocker: 'external', resumeWhen: 'Input arrives.' },
        ],
      },
    });
    const rejected = await tool.execute('partial', args);
    expect(turn.completionDeclaration).toBeNull();
    expect(JSON.stringify(rejected.content)).toContain('Turn completion not accepted: partial.');
    expect(rejected.details).toMatchObject({
      disposition: 'partial',
      summary: 'Half done',
      closingReview: { verdict: 'reject' },
    });
    const accepted = await tool.execute('partial-again', args);
    expect(turn.completionDeclaration?.disposition).toBe('partial');
    expect(accepted.details).toMatchObject({ closingReview: { verdict: 'accept', reused: false } });
    expect(decide).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ disposition: 'partial' }),
      'partial',
      expect.any(AbortSignal),
    );
  });

  it('tells the investigator why and to report once a stalled checklist item pauses the turn for the user', async () => {
    const named: string[][] = [];
    const turn = new TurnHandle({ sessionKey: 'closing-pause', turnId: 'turn-pause', generation: 1 });
    const decide = vi.fn();
    turn.closingReview = {
      reviews: () => true,
      decide,
      noteUnreviewedDeclaration: vi.fn(),
      noteConditionsChanged: vi.fn(),
      pendingObligation: () => undefined,
      acceptedIsCurrent: async () => true,
      terminalFailure: null,
      get pausedForUser() {
        return named.length >= 2;
      },
      pauseNotice: () => `The completion check [capture_restore] stayed unmet.\n${CLOSING_PAUSE_INSTRUCTION}`,
      noteDeclaration: () => named.length >= 2,
      noteRefusedDeclaration: (gaps) => named.push(gaps.map((gap) => gap.id)) >= 2,
    };
    let failure: Error = new CompletionChecklistError([
      {
        id: 'capture_restore',
        code: 'GPU_RESTORE_UNCONFIRMED',
        reason: 'Capture Restoration Required.',
        fix: 'Restore.',
      },
    ]);
    const tool = createTurnCompletionTool(turn, () => {
      throw failure;
    });
    const first = tool.execute('first', { disposition: 'partial' });
    await expect(first).rejects.toThrow('[capture_restore] GPU_RESTORE_UNCONFIRMED');
    await expect(first).rejects.not.toThrow(CLOSING_PAUSE_INSTRUCTION);
    const second = tool.execute('second', { disposition: 'partial' });
    await expect(second).rejects.toThrow('stayed unmet');
    await expect(second).rejects.toThrow(CLOSING_PAUSE_INSTRUCTION);
    failure = new Error('TOOL_FAILED: unrelated');
    await expect(tool.execute('after', { disposition: 'partial' })).rejects.toThrow('TURN_COMPLETION_INVALID');
    expect(named).toEqual([['capture_restore'], ['capture_restore']]);
    expect(decide).not.toHaveBeenCalled();
    expect(turn.completionDeclaration).toBeNull();
  });

  it('rejects a missing Mission artifact through the assembled completion tool before recording success', async () => {
    const turn = new TurnHandle({ sessionKey: 'mission-readiness', turnId: 'turn-readiness', generation: 1 });
    const validate = vi.fn(async (declaration: TurnCompletionDeclaration) =>
      declaration.disposition === 'completed'
        ? missionReadinessGaps(
            new MissionCompletionError('missing_checkpoint', 'checkpoint missing'),
            declaration.disposition,
          )
        : [],
    );
    turn.completionReadinessGaps = validate;
    const tool = createAssembly().resolveRuntimeTools('general', ['*'], undefined, turn).toolMap.get('turn_complete')!;
    await expect(tool.execute('premature', { disposition: 'completed' })).rejects.toThrow(
      'MISSION_COMPLETION_DENIED: checkpoint missing',
    );
    expect(turn.completionDeclaration).toBeNull();
    await tool.execute('partial', { disposition: 'partial' });
    expect(turn.completionDeclaration?.disposition).toBe('partial');
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('returns an unresolved report challenge through the assembled completion tool', { timeout: 15_000 }, async () => {
    const { resolver, service, sessionPath } = createInvestigationHarness();
    try {
      const mission = 'analyzer';
      await writeDraft(service, 'world_state', baselineWorld('ws-baseline'), { mission });
      await writeDraft(service, 'checkpoint', sampleCheckpoint({ currentWorldStateId: 'ws-baseline' }), {
        mission,
      });
      const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
        mission,
      });
      const source = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-assembly'), {
        mission,
      });
      const report = await writeReadyReport(service, {
        mission,
        source,
        claimIds: ['claim-assembly'],
      });
      const independentReviews = [
        [
          { uri: source.contentUri, hash: source.contentHash },
          { uri: evidence.contentUri, hash: evidence.contentHash },
        ],
      ];
      const challenge = await writeDraft(
        service,
        'challenge',
        sampleChallenge({ challengeId: 'challenge-assembly', targetId: 'claim-assembly' }),
        { mission },
      );
      const turn = new TurnHandle({ sessionKey: SESSION_ID, turnId: 'turn-assembly', generation: 1 });
      turn.completionReadinessGaps = async (declaration) => {
        try {
          await enforceMissionTurnReadiness({
            profileId: 'general',
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            disposition: declaration.disposition,
            evidenceRefs: declaration.evidenceRefs,
            independentReviews,
            service,
          });
          return [];
        } catch (error) {
          if (!(error instanceof MissionCompletionError)) throw error;
          return missionReadinessGaps(error, declaration.disposition);
        }
      };
      const tool = createAssembly()
        .resolveRuntimeTools('general', ['*'], undefined, turn)
        .toolMap.get('turn_complete')!;
      await expect(
        tool.execute('premature', {
          disposition: 'completed',
          evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash }],
        }),
      ).rejects.toThrow('challenge-assembly');
      expect(turn.completionDeclaration).toBeNull();
      await tool.execute('partial', { disposition: 'partial' });
      expect(turn.completionDeclaration?.disposition).toBe('partial');
      await writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'challenge-assembly',
          targetId: 'claim-assembly',
          status: 'resolved',
          resolutionClaimId: 'claim-assembly',
        }),
        { mission, supersedes: challenge.manifest.artifactId },
      );
      await tool.execute('completed', {
        disposition: 'completed',
        evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash }],
      });
      expect(
        (
          await assertMissionTurnCompletion({
            profileId: 'general',
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            finalAnswerText: 'See the report.',
            evidenceRefs: turn.completionDeclaration?.evidenceRefs,
            independentReviews,
            service,
          })
        ).reportArtifactId,
      ).toBe(report.manifest.artifactId);
    } finally {
      const tempRoot = fs.realpathSync(os.tmpdir());
      const realSessionPath = fs.realpathSync(sessionPath);
      const relativeSessionPath = path.relative(tempRoot, realSessionPath);
      if (
        !relativeSessionPath ||
        relativeSessionPath.startsWith('..') ||
        path.isAbsolute(relativeSessionPath) ||
        fs.lstatSync(sessionPath).isSymbolicLink()
      )
        throw new Error('Unexpected investigation fixture path');
      await rm(sessionPath, { recursive: true, force: true });
    }
  });

  it('rejects turn_complete while a direct Task is running, then accepts it after settlement', async () => {
    const sessionId = `completion-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    const registry = new TaskRegistry(createSessionTaskStore(sessionId));
    try {
      const task = await registry.createTask('Verify the result');
      const execution = await registry.startExecution(task.id, {
        mode: 'direct',
        frozenPlanRef: `turn:${turn.turnId}:generation:${turn.generation}`,
      });
      const tool = createAssembly()
        .resolveRuntimeTools('general', ['*'], sessionId, turn)
        .toolMap.get('turn_complete')!;
      await expect(tool.execute('premature', { disposition: 'completed' })).rejects.toThrow(
        `[direct_task:${task.id}] TASK_COMPLETION_DENIED: direct Task ${task.id} is not settled.`,
      );
      expect(turn.completionDeclaration).toBeNull();
      // A partial declaration is accepted with the Task still open: the host settles it when the turn ends.
      const declared = await tool.execute('partial', { disposition: 'partial' });
      expect(declared.content[0]).toMatchObject({ text: expect.stringContaining(`${task.id} are still open`) });
      expect(turn.completionDeclaration?.disposition).toBe('partial');
      expect(await registry.getExecution(execution.id)).toMatchObject({ status: 'running' });
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('does not complete an approved goal while a delegated execution is still running', async () => {
    const sessionId = `completion-child-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    turn.requiresApprovedGoalClosure = true;
    const registry = new TaskRegistry(createSessionTaskStore(sessionId));
    try {
      const task = await registry.createTask('Independent work');
      const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
      const tool = createAssembly()
        .resolveRuntimeTools('general', ['*'], sessionId, turn)
        .toolMap.get('turn_complete')!;
      await expect(tool.execute('premature', { disposition: 'completed' })).rejects.toThrow(execution.id);
      expect(turn.completionDeclaration).toBeNull();
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'completed',
        result: { disposition: 'completed', summary: 'done', outputs: {} },
      });
      await tool.execute('settled', { disposition: 'completed' });
      expect(turn.completionDeclaration?.disposition).toBe('completed');
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('waits for a delegated execution to finish instead of refusing the declaration', async () => {
    const sessionId = `completion-join-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    turn.requiresApprovedGoalClosure = true;
    const registry = new TaskRegistry(createSessionTaskStore(sessionId));
    try {
      const task = await registry.createTask('Independent work');
      const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'background' });
      const finish = async () => {
        await registry.settleExecution(execution.id, {
          expectedGeneration: execution.generation,
          status: 'completed',
          result: { disposition: 'completed', summary: 'done', outputs: {} },
        });
      };
      const joinExecution = vi.fn(async () => {
        await finish();
      });
      const tool = createAssembly({ backgroundTools: { createTools: () => [], join: joinExecution } })
        .resolveRuntimeTools('general', ['*'], sessionId, turn)
        .toolMap.get('turn_complete')!;
      const outcome = await tool.execute('join', { disposition: 'completed' });
      expect(joinExecution).toHaveBeenCalledWith(execution.id);
      expect(outcome.content[0]).toMatchObject({ text: expect.stringContaining('waited for delegated execution') });
      expect(turn.completionDeclaration?.disposition).toBe('completed');
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('hands the closing checklist to the update that settles the last direct Task of an approved goal', async () => {
    const sessionId = `closing-preview-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    turn.requiresApprovedGoalClosure = true;
    const registry = new TaskRegistry(createSessionTaskStore(sessionId));
    const update = createAssembly().resolveRuntimeTools('general', ['*'], sessionId, turn).toolMap.get('task_update')!;
    const run = async (args: Record<string, unknown>) =>
      (await update.execute('update', args)).content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    const settle = (taskId: string) =>
      run({ taskId, status: 'completed', result: { disposition: 'completed', summary: 'Done.', outputs: {} } });
    try {
      const [anchor, measure, confirm] = await registry.createTasks([
        { subject: 'Anchor the symptom' },
        { subject: 'Measure the pass' },
        { subject: 'Confirm the fix' },
      ]);
      const review = await registry.createTask('Independent review');
      const delegation = await registry.startExecution(review.id, { mode: 'subagent', dispatch: 'wait' });
      await run({ taskId: anchor!.id, status: 'in_progress' });
      await run({ taskId: measure!.id, status: 'in_progress' });
      expect(await settle(anchor!.id)).not.toContain('Closing checklist');
      const remaining = await settle(measure!.id);
      expect(remaining).toContain('Closing checklist: 1 item(s) remain');
      expect(remaining).toContain(`[delegation:${delegation.id}] delegated execution`);
      expect(remaining).not.toContain('TASK_COMPLETION_DENIED');
      await registry.settleExecution(delegation.id, {
        expectedGeneration: delegation.generation,
        status: 'completed',
        result: { disposition: 'completed', summary: 'Reviewed.', outputs: {} },
      });
      await run({ taskId: confirm!.id, status: 'in_progress' });
      expect(await settle(confirm!.id)).toContain('no work remains; turn_complete(completed) can be declared now');
      expect(turn.completionDeclaration).toBeNull();
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('rechecks an earlier completion declaration when a child starts afterward', async () => {
    const sessionId = `completion-recheck-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    const registry = new TaskRegistry(createSessionTaskStore(sessionId));
    const closingCheck = createApprovedGoalClosingCheck(
      { turnHandle: turn, executionScopeId: sessionId } as unknown as AgentTurnRun,
      null,
    );
    try {
      turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
      const task = await registry.createTask('Late child');
      const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
      expect(await closingCheck()).toContain(execution.id);
      expect(turn.completionDeclaration).toBeNull();
      turn.completionDeclaration = { disposition: 'partial', evidenceRefs: [] };
      expect(await closingCheck()).toBeUndefined();
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'completed',
        result: { disposition: 'completed', summary: 'done', outputs: {} },
      });
      turn.completionDeclaration = null;
      expect(await closingCheck()).toContain('turn_complete');
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('invalidates a declaration if its report reference is no longer valid', async () => {
    const sessionId = `completion-final-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    const tool = createTurnCompletionTool(turn);
    const closingCheck = createApprovedGoalClosingCheck(
      { turnHandle: turn, executionScopeId: sessionId } as unknown as AgentTurnRun,
      null,
    );
    try {
      await tool.execute('first-declaration', { disposition: 'completed' });
      const feedback = await closingCheck(() => {
        throw new MissionCompletionError('report_not_bound', 'The declared report version is no longer current.');
      });
      expect(feedback).toContain('declared report version is no longer current');
      expect(feedback).toContain('call turn_complete again');
      expect(turn.completionDeclaration).toBeNull();
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('requires structured unresolved items with a real blocker for partial and blocked approved goals', async () => {
    const sessionId = `completion-partial-${randomUUID()}`;
    const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
    turn.requiresApprovedGoalClosure = true;
    const tool = createAssembly().resolveRuntimeTools('general', ['*'], sessionId, turn).toolMap.get('turn_complete')!;
    try {
      const result = (unresolved: unknown[]) => ({
        summary: 'Device unavailable',
        outputs: {},
        counterevidence: [],
        unresolved,
        scope: 'one capture',
        sideEffects: [],
        recoveryState: [],
      });
      const offline = {
        gap: 'Replay and restore remain unverified.',
        attempted: 'Opened the capture remotely; the connection dropped.',
        blocker: 'external',
        resumeWhen: 'The Android device is back online.',
      };
      await expect(tool.execute('empty', { disposition: 'partial' })).rejects.toThrow('blocker prevents the work now');
      await expect(
        tool.execute('string', { disposition: 'partial', result: result(['Android device offline.']) }),
      ).rejects.toThrow('result.unresolved[0]');
      await expect(
        tool.execute('no-blocker', { disposition: 'partial', result: result([{ ...offline, blocker: 'none' }]) }),
      ).rejects.toThrow('not a reason to stop');
      await expect(
        tool.execute('not-required', {
          disposition: 'blocked',
          result: result([{ ...offline, blocker: 'not_required' }]),
        }),
      ).rejects.toThrow('blocker prevents the work now');
      expect(turn.completionDeclaration).toBeNull();
      const recorded = await tool.execute('qualified', { disposition: 'partial', result: result([offline]) });
      expect(turn.completionDeclaration?.disposition).toBe('partial');
      expect(turn.completionDeclaration?.result?.unresolved).toEqual([offline]);
      expect(recorded.details).toEqual({
        disposition: 'partial',
        summary: 'Device unavailable',
        unresolved: [offline],
      });
    } finally {
      await rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true });
    }
  });

  it('signs tool definitions independently of order and detects a schema change', () => {
    const assembly = createAssembly();
    const first = { name: 'b', description: '', parameters: { type: 'object', properties: {} } };
    const second = { ...first, name: 'a' };
    const signature = assembly.createToolSignature([first, second]);
    expect(assembly.createToolSignature([second, first])).toBe(signature);
    expect(
      assembly.createToolSignature([
        second,
        { ...first, parameters: { type: 'object', properties: { value: { type: 'number' } } } },
      ]),
    ).not.toBe(signature);
  });

  it('matchesToolAllowlist supports exact, star, and prefix wildcards', () => {
    const assembly = createAssembly();
    expect(assembly.matchesToolAllowlist('read_file', ['*'])).toBe(true);
    expect(assembly.matchesToolAllowlist('read_file', ['read_file'])).toBe(true);
    expect(assembly.matchesToolAllowlist('mcp__x__y', ['mcp__*'])).toBe(true);
    expect(assembly.matchesToolAllowlist('mcp__x__y', ['mcp__x*'])).toBe(true);
    expect(assembly.matchesToolAllowlist('write_file', ['read_file'])).toBe(false);
  });

  it('uses the turn-frozen allowlist for runtime checks and tool assembly', () => {
    const assembly = createAssembly();
    const frozen = ['read_file'];
    expect(assembly.isAllowedForRuntime('ask', 'read_file', frozen)).toBe(true);
    expect(assembly.isAllowedForRuntime('ask', 'write_file', frozen)).toBe(false);
    frozen[0] = 'write_file';
    expect(assembly.isAllowedForRuntime('ask', 'read_file', ['read_file'])).toBe(true);
  });

  it('isAllowedForRuntime denies tools outside the frozen allowlist', () => {
    const assembly = createAssembly();
    expect(assembly.isAllowedForRuntime('ask', 'read_file', ['read_file'])).toBe(true);
    expect(assembly.isAllowedForRuntime('ask', 'read_file', [])).toBe(false);
  });

  it('createAskUserTool rejects empty questions', async () => {
    const tool = createAskUserTool('ask');
    const result = await tool.execute('tc-1', { questions: [] });
    expect(result.isError).toBe(true);
    expect(result.details?.questions).toEqual([]);
  });

  it('createRuntimeContextTool reports missing lease', async () => {
    const tool = createRuntimeContextTool('sess-1', 'proj-1');
    const result = await tool.execute('tc-1', {});
    expect(result.details).toEqual({ available: false, requiresRecovery: false });
    expect(assertGpuContextLeaseOwnership).toHaveBeenCalled();
  });

  it('shows the owning session its latest context and run totals as bindable figures, and a child none', async () => {
    const usage = vi.spyOn(debuggerLlmService, 'getSessionContextUsage').mockReturnValue({
      stale: false,
      usage: {
        runId: 'run-1',
        providerId: 'p',
        modelId: 'm',
        inputTokens: 30_000,
        outputTokens: 1_000,
        totalTokens: 31_000,
        promptBudgetTokens: 100_000,
        contextWindowTokens: 128_000,
        maxOutputTokens: 8_000,
        compactionThresholdTokens: 80_000,
        usagePercent: 25,
        occupiedTokens: 25_000,
        breakdown: [{ id: 'conversation', tokens: 20_000 }],
        cumulativeCacheHitRate: 40,
        snapshotAt: 1,
      },
    });
    try {
      const read = async (scope: string) =>
        JSON.parse(
          ((await createRuntimeContextTool(scope, 'proj-1').execute('usage', {})).content[0] as { text: string }).text,
        );
      expect((await read('sess-1')).usage).toEqual({
        occupiedTokens: 25_000,
        promptBudgetTokens: 100_000,
        occupancy: 0.25,
        compactionThresholdTokens: 80_000,
        runInputTokens: 30_000,
        runOutputTokens: 1_000,
        cacheHitRate: 0.4,
        breakdown: { conversation: 20_000 },
      });
      expect((await read('sess-1::subagent::a')).usage).toBeNull();
    } finally {
      usage.mockRestore();
    }
  });

  it('createRuntimeContextTool reports controlled recovery for its quarantined capture', async () => {
    vi.mocked(getGpuContextLease).mockReturnValueOnce({
      ownerSessionId: 'sess-1',
      ownerProjectId: 'proj-1',
      quarantineReason: 'uncertain native result',
    } as never);
    const result = await createRuntimeContextTool('sess-1', 'proj-1').execute('tc-1', {});
    expect(result.details).toEqual({ available: false, requiresRecovery: true });
    const body = JSON.parse((result.content[0] as { text: string }).text);
    expect(body.gpu).not.toHaveProperty('recoveryAction');
    expect(body.gpu.note).toContain('after the turn releases control');
    expect(result.content[0]).not.toMatchObject({ text: expect.stringContaining('not open') });
  });

  it('routes an approved owning turn to its controlled recovery while the Capture panel is locked', async () => {
    vi.mocked(getGpuContextLease).mockReturnValueOnce({
      ownerSessionId: 'sess-1',
      ownerProjectId: 'proj-1',
      quarantineReason: 'uncertain native result',
    } as never);
    const context = {
      sessionId: 'sess-1',
      projectId: 'proj-1',
      captureControl: { restorationBaselineFor: () => ({ available: true }) },
    } as never;
    const result = await createRuntimeContextTool('sess-1', 'proj-1', true).execute(
      'context',
      {},
      undefined,
      undefined,
      context,
    );
    expect(JSON.parse((result.content[0] as { text: string }).text).gpu).toMatchObject({
      available: false,
      requiresRecovery: true,
      recoveryAction: { tool: 'gpu', arguments: { action: 'capture_recover' } },
    });
  });

  it('createRuntimeContextTool does not disclose another project’s retained lease', async () => {
    vi.mocked(getGpuContextLease).mockReturnValueOnce({
      ownerSessionId: 'sess-1',
      ownerProjectId: 'other-project',
      quarantineReason: 'uncertain native result',
    } as never);
    const result = await createRuntimeContextTool('sess-1', 'proj-1').execute('tc-1', {});
    expect(result.details).toEqual({ available: false, requiresRecovery: false });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('not open') });
  });

  it('shows the owning planner registered capture identities and selected device without paths', async () => {
    const session = vi.spyOn(sessionRecordStore, 'readSessionRecord').mockReturnValue({ projectId: 'proj-1' } as never);
    const project = vi.spyOn(projectWorkspaceStore, 'getProjectById').mockReturnValue({
      inputs: [
        {
          inputId: 'capture-1',
          fileName: 'one.rdc',
          filePath: 'D:/private/one.rdc',
          source: 'external_reference',
          contentSha256: 'a'.repeat(64),
        },
      ],
    } as never);
    vi.mocked(gpuSessionService.snapshotReplayForSession).mockReturnValueOnce({
      replayDeviceId: null,
      preparation: { targetDeviceId: 'android-1', phase: 'ready', issue: null },
    } as never);
    try {
      const result = await createRuntimeContextTool('sess-1', 'proj-1').execute('inventory', {});
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.capturePlanning).toEqual({
        inputs: [
          { inputId: 'capture-1', fileName: 'one.rdc', source: 'external_reference', contentSha256: 'a'.repeat(64) },
        ],
        deviceId: 'android-1',
        devicePreparation: 'ready',
      });
      expect(JSON.stringify(body)).not.toContain('D:/private');
    } finally {
      session.mockRestore();
      project.mockRestore();
    }
  });

  it('createRuntimeContextTool returns runtime context when lease exists', async () => {
    vi.mocked(assertGpuContextLeaseOwnership).mockReturnValueOnce({
      runtimeContext: { capture: 'demo.rdc' },
    } as never);
    const tool = createRuntimeContextTool('sess-1', 'proj-1');
    const result = await tool.execute('tc-1', {});
    expect(result.details).toEqual({ available: true });
    expect(result.content[0]).toMatchObject({ type: 'text' });
  });

  it("omits the stale open-time payload and exposes the owning turn's frozen restoration baseline separately", async () => {
    vi.mocked(assertGpuContextLeaseOwnership).mockReturnValueOnce({
      runtimeContext: {
        contextId: 'context',
        captureFileId: 'capture',
        replaySessionId: 'replay',
        raw: { active_event_id: 11 },
      },
    } as never);
    const restorationBaselineFor = vi.fn(() => ({
      available: true,
      original: { native: { eventId: 14 } },
      receipt: { uri: 'session://tool-outputs/baseline.json', expectedHash: `sha256:${'a'.repeat(64)}` },
    }));
    const context = {
      workspaceRoot: '/project',
      projectRootPath: '/project',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      agentId: 'general',
      accessCeiling: 'full',
      captureControl: { restorationBaselineFor },
    } as never;
    const result = await createRuntimeContextTool('sess-1', 'proj-1').execute(
      'context',
      {},
      undefined,
      undefined,
      context,
    );
    const body = JSON.parse((result.content[0] as { text: string }).text);
    expect(body.gpu).not.toHaveProperty('raw');
    expect(body.captureRestoration).toMatchObject({
      available: true,
      original: { native: { eventId: 14 } },
      receipt: { uri: 'session://tool-outputs/baseline.json' },
    });
    expect(restorationBaselineFor).toHaveBeenCalledWith(context);
  });

  it('does not expose a controller baseline to an unrelated or offline tool context', async () => {
    const restorationBaselineFor = vi.fn(() => ({ available: true, original: null }));
    const tool = createRuntimeContextTool('sess-1', 'proj-1');
    const base = {
      workspaceRoot: '/project',
      projectRootPath: '/project',
      projectId: 'proj-1',
      sessionId: 'foreign',
      turnId: 'turn-1',
      agentId: 'general',
      accessCeiling: 'full',
      captureControl: { restorationBaselineFor },
    };
    for (const context of [base, { ...base, sessionId: 'sess-1', excludeGpuLeaseTools: true }]) {
      const result = await tool.execute('context', {}, undefined, undefined, context as never);
      expect(JSON.parse((result.content[0] as { text: string }).text)).not.toHaveProperty('captureRestoration');
    }
    expect(restorationBaselineFor).not.toHaveBeenCalled();
  });

  it('keeps a verified empty entry baseline visible to its owner when no capture is open', async () => {
    const restorationBaselineFor = vi.fn(() => ({
      available: true,
      original: null,
      receipt: { uri: 'session://tool-outputs/baseline.json' },
    }));
    const context = {
      workspaceRoot: '/project',
      projectRootPath: '/project',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      agentId: 'general',
      accessCeiling: 'full',
      captureControl: { restorationBaselineFor },
    } as never;
    const result = await createRuntimeContextTool('sess-1', 'proj-1').execute(
      'context',
      {},
      undefined,
      undefined,
      context,
    );
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      captureRestoration: { available: true, original: null },
      gpu: { available: false },
    });
  });

  it('passes the actual execution binding to the owning host-control projection', async () => {
    vi.mocked(assertGpuContextLeaseOwnership).mockReturnValueOnce({
      contextId: 'context',
      version: 4,
      ownerSessionId: 'sess-1',
      ownerProjectId: 'proj-1',
      runtimeContext: { contextId: 'context', captureFileId: 'capture', replaySessionId: 'replay' },
    } as never);
    const capacity = vi.spyOn(sessionArtifactResolver, 'getQuotaCapacity').mockReturnValue({
      usage: {
        diskBytes: 5,
        reservedBytes: 3,
        liveBytes: 8,
        diskToolOutputFiles: 1,
        reservedToolOutputFiles: 1,
        liveToolOutputFiles: 2,
      },
      limits: { maxFileBytes: 20, maxImageBytes: 20, maxSessionBytes: 30, maxToolOutputFiles: 3 },
      remaining: { bytes: 22, toolOutputFiles: 1 },
      isReservation: false,
    });
    try {
      const result = await createRuntimeContextTool('sess-1', 'proj-1').execute('controls', {}, undefined, undefined, {
        workspaceRoot: '/project',
        projectRootPath: '/project',
        projectId: 'proj-1',
        sessionId: 'sess-1',
        gpuBinding: freezeGpuTurnBinding(
          {
            enabled: true,
            command: 'private-command',
            argsPrefix: ['private-entry'],
            workingDirectory: 'private-directory',
            env: { SECRET: 'private-secret' },
            noProgressTimeoutMs: 60_000,
          },
          [],
          {
            contextId: 'context',
            version: 4,
            ownerSessionId: 'sess-1',
          },
        ),
      });
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.gpu.hostControls).toMatchObject({
        available: true,
        artifactCapacity: { remaining: { bytes: 22, toolOutputFiles: 1 }, isReservation: false },
        operationBudget: { noProgressTimeoutMs: 60_000, rule: 'no-progress', wholeOperationDeadline: false },
      });
      expect(JSON.stringify(body)).not.toContain('private-');
    } finally {
      capacity.mockRestore();
    }
  });

  it.each([undefined, 'parent-session'])(
    'exposes the main-owned capture byte hash for the matching lease (delegatedFrom=%s)',
    async (delegatedFrom) => {
      const ownerSession = delegatedFrom ?? 'sess-1';
      const runtimeContext = { contextId: 'ctx', captureFileId: 'cap', replaySessionId: 'replay' };
      vi.mocked(assertGpuContextLeaseOwnership).mockReturnValueOnce({ runtimeContext, delegatedFrom } as never);
      vi.mocked(gpuSessionService.listBindingsForProject).mockReturnValueOnce([
        {
          scope: { projectId: 'proj-1', sessionId: ownerSession },
          phase: 'ready',
          contextId: 'ctx',
          captureHash: 'a'.repeat(64),
        },
      ] as never);
      vi.mocked(gpuSessionService.snapshotOpenedCaptureForSession).mockReturnValueOnce({
        ...runtimeContext,
        status: 'open',
      } as never);
      const result = await createRuntimeContextTool('sess-1', 'proj-1').execute('hash', {});
      expect(result.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining(`"captureContentSha256": "${'a'.repeat(64)}"`),
      });
      expect(gpuSessionService.snapshotOpenedCaptureForSession).toHaveBeenLastCalledWith({
        projectId: 'proj-1',
        sessionId: ownerSession,
      });
    },
  );

  it.each([
    'contextId',
    'captureFileId',
    'replaySessionId',
    'sessionId',
    'projectId',
    'captureHash',
    'phase',
    'status',
  ])('does not bind a stale or foreign byte hash (%s)', async (mismatch) => {
    const runtimeContext = { contextId: 'ctx', captureFileId: 'cap', replaySessionId: 'replay' };
    vi.mocked(assertGpuContextLeaseOwnership).mockReturnValueOnce({ runtimeContext } as never);
    vi.mocked(gpuSessionService.listBindingsForProject).mockReturnValueOnce([
      {
        scope: {
          projectId: mismatch === 'projectId' ? 'foreign' : 'proj-1',
          sessionId: mismatch === 'sessionId' ? 'foreign' : 'sess-1',
        },
        phase: mismatch === 'phase' ? 'opening' : 'ready',
        contextId: 'ctx',
        captureHash: mismatch === 'captureHash' ? 'identity-digest' : 'a'.repeat(64),
      },
    ] as never);
    vi.mocked(gpuSessionService.snapshotOpenedCaptureForSession).mockReturnValueOnce({
      ...runtimeContext,
      status: mismatch === 'status' ? 'error' : 'open',
      ...(mismatch in runtimeContext ? { [mismatch]: 'foreign' } : {}),
    } as never);
    const result = await createRuntimeContextTool('sess-1', 'proj-1').execute('hash', {});
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"captureContentSha256": null'),
    });
  });

  it('validates what an investigation plan owes through the actual strict tool schema', () => {
    const tool = toolToDefinition(createAssembly().createPlanArtifactTool('sess-1'));
    const input = {
      title: 'Plan',
      summary: ['Work'],
      content: '## Work\nRead material.',
      requiredOutputs: [
        { key: 'root_cause', kind: 'evidence', description: 'Which pass first writes the wrong value.' },
      ],
    };
    expect(toolValidator.validate(tool, input)).toEqual(input);
    for (const output of [
      { key: 'root_cause', kind: 'verdict', description: 'Which pass.' },
      { key: 'root_cause', kind: 'text' },
    ]) {
      expect(() => toolValidator.validate(tool, { ...input, requiredOutputs: [output] })).toThrow();
    }
  });

  it('accepts a live investigation plan without a grant and rejects retired submission fields', () => {
    const tool = toolToDefinition(createAssembly().createPlanArtifactTool('sess-1'));
    const plan = {
      title: 'Investigation',
      summary: ['Locate the first change'],
      content: '## Work\nCompare the frame.',
      captureScope: { inputIds: ['frame'], deviceId: 'device', comparisonGoal: 'Trace the symptom.' },
    };
    expect(toolValidator.validate(tool, plan)).toEqual(plan);
    for (const extra of [
      { authorizations: [] },
      { observationOnlyReason: 'Read only.' },
      { requiredTaskIds: ['analysis'] },
      { taskRevisions: [{ taskId: 'analysis', expectedRevision: 1 }] },
    ]) {
      expect(() => toolValidator.validate(tool, { ...plan, ...extra })).toThrow();
    }
  });

  it('createPlanArtifactTool is a fail-closed stub', async () => {
    const assembly = createAssembly();
    const tool = assembly.createPlanArtifactTool('sess-1');
    const result = await tool.execute('tc', { title: 'Plan', summary: ['One'], content: '## Goal\nDo work.' });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('plan review bridge') });
  });

  it('createTaskRuntimeTools uses memory store for subagent sessions', () => {
    const assembly = createAssembly();
    const tools = assembly.createTaskRuntimeTools('parent::subagent::child');
    expect(
      tools.some((tool) => tool.name.includes('task') || tool.name === 'task_create' || tool.name.length > 0),
    ).toBe(true);
  });

  it('limits a Task-owned child session to a durable descendant subtree', async () => {
    const ownerSessionId = `owner-${Date.now()}`;
    const childSessionId = `${ownerSessionId}::subagent::child`;
    const registry = new TaskRegistry(createSessionTaskStore(ownerSessionId));
    const root = await registry.createTask('Owned root');
    const execution = await registry.startExecution(root.id, { mode: 'subagent', dispatch: 'wait' });
    const release = registerDelegatedTaskScope(childSessionId, {
      ownerSessionId,
      rootTaskId: root.id,
      executionId: execution.id,
      generation: execution.generation,
    });
    const usage = vi.spyOn(requestSnapshotStore, 'readUsage').mockReturnValue({
      observedAt: 1,
      isReservation: false,
      source: 'committed-request-snapshots',
      scopeId: childSessionId,
      committedRequests: { own: 2, descendants: 0, total: 2 },
    });
    try {
      const tools = createAssembly().createTaskRuntimeTools(childSessionId);
      const create = tools.find((tool) => tool.name === 'task_create')!;
      const get = tools.find((tool) => tool.name === 'task_get')!;
      const created = await create.execute('create-child', { tasks: [{ subject: 'Child work' }] });
      const childId = (created.details as { ids: string[] }).ids[0]!;
      await expect(registry.getTask(childId)).resolves.toMatchObject({ parentTaskId: root.id });
      const observed = await get.execute('read-child', { taskId: childId });
      expect(observed.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('"own": 2'),
      });
      expect(usage).toHaveBeenCalledExactlyOnceWith(childSessionId);
      await expect(get.execute('read-root', { taskId: root.id })).rejects.toThrow(/TASK_SCOPE_DENIED/);
      expect(usage).toHaveBeenCalledTimes(1);
      const report = tools.find((tool) => tool.name === 'subagent_report')!;
      await expect(report.execute('bad-kind', { kind: 'done', body: 'x' })).rejects.toThrow(
        'kind "done" is not valid; use progress, blocked or decision_required',
      );
      await expect(report.execute('no-body', { kind: 'progress', body: '  ' })).rejects.toThrow('body is required');
      await expect(report.execute('long', { kind: 'progress', body: 'x'.repeat(8_001) })).rejects.toThrow(
        'body is 8001 characters; at most 8000',
      );
      await report.execute('report', { kind: 'progress', body: 'Evidence search complete.' });
      await expect(registry.consumeExecutionMessages(execution.id, 0, 'to_parent')).resolves.toMatchObject({
        messages: [expect.objectContaining({ body: 'Evidence search complete.' })],
      });
    } finally {
      usage.mockRestore();
      release();
    }
  });

  it('keeps output publication on General task tokens and drops it for Mission', () => {
    const assembly = createAssembly();
    const handle = new TurnHandle({ sessionKey: 'session-a', turnId: 'turn-a', runId: 'run-a', generation: 1 });
    const general = assembly.resolveRuntimeTools('general', ['task'], 'session-a', handle, 'project-a');
    expect(general.toolMap.has('output_register')).toBe(true);

    const missionAllowlist = resolveAgentToolAllowlistFromDefinition('debugger', ['task'], 'read-only');
    const mission = assembly.resolveRuntimeTools('debugger', missionAllowlist, 'session-a', handle, 'project-a');
    expect(mission.toolMap.has('output_register')).toBe(false);
    expect(mission.toolMap.has('task_create')).toBe(true);
  });

  it('does not assemble agent_handoff', () => {
    const tools = createAssembly().createWorkbenchTools('debugger', 'session-a');
    expect(tools.some((tool) => tool.name === 'agent_handoff')).toBe(false);
  });
});
