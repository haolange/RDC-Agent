import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? process.cwd(), getAppPath: () => process.cwd() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: () => '',
    encryptString: (v: string) => Buffer.from(v),
  },
}));
const native = vi.hoisted(() => ({ executeCLI: vi.fn<(command: string, argv?: string[]) => Promise<unknown>>() }));
vi.mock('../../gpu-tool/GpuCliInvokerService', () => ({ gpuCliInvokerService: native }));
vi.mock('../../gpu-tool/GpuExecutionReceipts', async (original) => ({
  ...(await original<typeof import('../../gpu-tool/GpuExecutionReceipts')>()),
  gpuExecutionReceipts: { listEach: () => [] },
}));
vi.mock('../attachments/ToolImagePreviewStore', () => ({
  recordToolImagePreview: vi.fn(async (input: { fileName: string; mimeType: string }) => ({
    previewId: 'preview',
    fileName: input.fileName,
    mimeType: input.mimeType,
  })),
}));
import { toolToDefinition, type ToolExecutionContext } from '../agent/AgentTool';
import { ToolValidator } from '../core/ToolValidator';
import {
  clearGpuContextLeases,
  getGpuContextLease,
  setGpuRuntimeContextForSession,
  grantDelegatedLease,
  revokeDelegatedLease,
  registerGpuFault,
} from '../../gpu-tool/GpuRuntimeContextRegistry';
import { resolveGpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import { freezeGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import { GpuNativeFailure } from '../../gpu-tool/GpuNativeProtocol';
import { searchTools } from '../tools/ToolSearch';
import { isReadOnlyGpuObservation } from '../../gpu-tool/gpuQuarantineDecision';
import { createGpuTool, GPU_STARTING_POINTS } from './GpuTool';
import type { GpuToolInput } from '../../gpu-tool/GpuToolInput';
import type { GpuOperationDefinition } from '../../gpu-tool/GpuOperationCatalog';
import type { ApprovedCaptureController } from './ApprovedCaptureController';

const settings = {
  enabled: true,
  command: 'configured-gpu-tool.exe',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};
const processIdentity = {
  status: 'available',
  daemon: { pid: 10, start_generation: 'windows-filetime:1' },
  worker: { pid: 11, start_generation: 'windows-filetime:2' },
};
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function operation(name: string, overrides: Partial<GpuOperationDefinition> = {}): GpuOperationDefinition {
  return {
    name,
    namespace: name.split('.')[0]!,
    description: `${name} description`,
    input_schema: {
      type: 'object',
      properties: { session_id: { type: 'string' }, event_id: { type: 'integer' } },
      required: ['session_id'],
      additionalProperties: false,
    },
    scope: 'replay',
    effects: ['replay_position'],
    evidence_kind: null,
    path_inputs: [],
    prerequisites: [{ requires: 'session_id' }],
    backends: ['renderdoc'],
    execution_budget: {
      rule: 'no_progress',
      default_no_progress_ms: 300_000,
      min_no_progress_ms: 30_000,
      max_no_progress_ms: 3_600_000,
    },
    ...overrides,
  };
}
const searchActions = operation('event.search_actions');
const listArtifacts = operation('vfs.ls', {
  scope: 'global',
  effects: ['replay_position', 'artifact_write'],
  prerequisites: [],
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
});
const exportTexture = operation('export.texture', {
  effects: ['replay_position', 'artifact_write'],
  path_inputs: [{ name: 'output_path', access: 'write' }],
  input_schema: {
    type: 'object',
    properties: { session_id: { type: 'string' }, texture_id: { type: 'string' }, output_path: { type: 'string' } },
    required: ['session_id', 'texture_id', 'output_path'],
    additionalProperties: false,
  },
});
const diffImages = operation('artifact.diff_images', {
  scope: 'global',
  effects: ['artifact_write'],
  prerequisites: [],
  path_inputs: [
    { name: 'image_a_path', access: 'read' },
    { name: 'image_b_path', access: 'read' },
    { name: 'output_path', access: 'write' },
  ],
  input_schema: {
    type: 'object',
    properties: {
      image_a_path: { type: 'string' },
      image_b_path: { type: 'string' },
      output_path: { type: 'string' },
    },
    required: ['image_a_path', 'image_b_path'],
    additionalProperties: false,
  },
});
const setActive = operation('event.set_active');
const debugStart = operation('shader_debug.start', { effects: ['shader_debug', 'replay_position'] });
const replaceShader = operation('shader.edit_and_replace', {
  effects: ['shader_replacement', 'replay_position', 'artifact_write'],
  evidence_kind: 'intervention',
});
const catalog = [searchActions, listArtifacts, exportTexture, diffImages, setActive, debugStart, replaceShader];

let workspace: string;

function context(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const lease = setGpuRuntimeContextForSession(
    's',
    {
      contextId: 'ctx',
      runtimeOwner: 'owner',
      ownerLeaseId: 'lease',
      backend: 'local',
      replaySessionId: 'replay',
      captureFileId: 'file',
      updatedAt: 1,
    },
    { projectId: 'p' },
  )!;
  return {
    sessionId: 's',
    projectId: 'p',
    turnId: 't',
    workspaceRoot: workspace,
    projectRootPath: workspace,
    visionInputMode: 'native',
    gpuBinding: freezeGpuTurnBinding(settings, catalog, lease),
    ...overrides,
  };
}

function cli(exitCode: number, body: unknown) {
  return { exitCode, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '', duration_ms: 1 };
}

/** A native replay whose active event moves with the operations it runs. */
function replay(
  options: {
    movesTo?: number;
    restores?: boolean;
    answer?: (name: string, args: Record<string, unknown>) => unknown;
  } = {},
) {
  const state = { active: 42 };
  native.executeCLI.mockImplementation(async (command: string, argv: string[] = []) => {
    if (command !== 'call') return cli(0, { ok: true, result_kind: command, data: { command } });
    const [name, , json] = argv;
    const args = JSON.parse(json!) as Record<string, unknown>;
    if (name === 'session.get_context')
      return cli(0, {
        ok: true,
        result_kind: name,
        meta: { process_identity: processIdentity },
        data: {
          context_id: 'ctx',
          current_session_id: 'replay',
          runtime: { active_event_id: state.active },
          sessions: [{ session_id: 'replay', capture_file_id: 'file', shader_replacements: [] }],
        },
      });
    if (name === 'event.set_active') {
      if (options.restores !== false) state.active = Number(args.event_id);
      return cli(0, { ok: true, result_kind: name, data: { active_event_id: state.active } });
    }
    if (options.movesTo !== undefined) state.active = options.movesTo;
    const answered = options.answer?.(name!, args);
    return answered && typeof answered === 'object' && 'exitCode' in answered
      ? answered
      : cli(0, { ok: true, result_kind: name, meta: { process_identity: processIdentity }, data: answered ?? {} });
  });
  return state;
}

const calledOperations = () =>
  native.executeCLI.mock.calls.map(([command, argv]) => (command === 'call' ? argv![0] : command));

beforeEach(() => {
  native.executeCLI.mockReset();
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-tool-test-')));
});
afterEach(() => {
  clearGpuContextLeases();
  fs.rmSync(workspace, { recursive: true, force: true });
});

const observe = {
  access: 'observe',
  operations: 'observe',
  discovery: 'observe',
  actions: ['enumerate', 'doctor', 'version', 'preview_status'],
} as const;
const control = {
  access: 'mutate',
  operations: 'none',
  discovery: 'full',
  actions: ['enumerate', 'doctor', 'version', 'capture_select', 'capture_restore', 'capture_recover'],
} as const;
const execute = {
  access: 'execute',
  operations: 'execute',
  discovery: 'full',
  actions: ['preview_status'],
} as const;

describe('gpu input', () => {
  const validator = new ToolValidator();
  const operation = 'texture.get_pixel_history';
  const direct = { operation, args: { x: 12, y: 24, target: { rt_index: 0 }, channels: { red: true } } };
  const describeOperation = { discovery: { kind: 'describe', operation } };
  const select = { action: 'capture_select', inputId: 'registered' };
  const experiment = { ...direct, experimentId: 'experiment' };
  const list = { discovery: { kind: 'list', limit: 3, cursor: { offset: 20, fingerprint: 'a'.repeat(64) } } };
  const malformed = [
    { action: 'capture_select', capturePath: '/file.rdc' },
    { action: 'capture_select' },
    { action: 'doctor', inputId: 'unexpected' },
    { gpu: direct },
    { ...direct, ...describeOperation },
    { ...direct, ...select },
    { ...direct, mode: 'execute' },
    { ...direct, args: [] },
    { ...describeOperation, experimentId: 'e' },
    { discovery: { kind: 'search', query: '   ' } },
    { discovery: { kind: 'list', query: 'hidden' } },
    { discovery: { kind: 'list', limit: 21 } },
    { discovery: { kind: 'list', cursor: { offset: -1, fingerprint: 'a'.repeat(64) } } },
    { discovery: { kind: 'list', cursor: { offset: 0, fingerprint: 'invalid' } } },
    { discovery: { kind: 'list', cursor: { offset: 0, fingerprint: 'a'.repeat(64), hidden: 1 } } },
  ];
  it.each([
    {
      capabilities: observe,
      allowed: [direct, { operation }, { action: 'preview_status' }],
      denied: [experiment, select],
    },
    { capabilities: execute, allowed: [direct, experiment], denied: [select, { action: 'doctor' }] },
    {
      capabilities: control,
      allowed: [select, { action: 'capture_restore' }, { action: 'capture_recover' }],
      denied: [direct, experiment, { action: 'preview_status' }],
    },
  ])(
    'gives the provider, tool search and admission the same $capabilities.access contract',
    async ({ capabilities, allowed, denied }) => {
      const tool = createGpuTool('s', 'p', capabilities);
      const definition = toolToDefinition(tool);
      expect(searchTools([tool]).matches[0].parameters).toEqual(definition.parameters);
      expect(tool.spec.access).toBe(capabilities.access);
      expect(tool.spec.concurrency).toBe('exclusive');
      for (const input of [
        ...allowed,
        describeOperation,
        list,
        { discovery: { kind: 'search', query: 'pixel history' } },
      ]) {
        expect(validator.validate(definition, input)).toEqual(input);
        expect(() => tool.validateArgs?.(input as GpuToolInput)).not.toThrow();
      }
      for (const input of [...denied, ...malformed]) {
        expect(() => validator.validate(definition, input)).toThrow();
        expect(() => tool.validateArgs?.(input as GpuToolInput)).toThrow();
        expect((await tool.execute('invalid', input as GpuToolInput, undefined, undefined, context())).isError).toBe(
          true,
        );
      }
      expect(native.executeCLI).not.toHaveBeenCalled();
    },
  );

  it('names only starting points that the shipped catalog has and an observation may run', () => {
    const { tools } = JSON.parse(fs.readFileSync('scripts/fidelity/gpu-tool-guide-catalog.json', 'utf8')) as {
      tools: GpuOperationDefinition[];
    };
    const observable = tools.filter(isReadOnlyGpuObservation).map((definition) => definition.name);
    expect(observable).toEqual(expect.arrayContaining(GPU_STARTING_POINTS));
  });

  it('admits diagnostics alone on an offline tool', () => {
    const tool = createGpuTool('s', 'p', {
      access: 'observe',
      operations: 'none',
      discovery: 'none',
      actions: ['doctor'],
    });
    const definition = toolToDefinition(tool);
    expect(Object.keys(definition.parameters.properties!)).toEqual(['action']);
    expect(validator.validate(definition, { action: 'doctor' })).toEqual({ action: 'doctor' });
    expect(() => validator.validate(definition, list)).toThrow();
    expect(() => tool.validateArgs?.(list as GpuToolInput)).toThrow();
  });

  it('exposes approved discovery on the same tool only while its binding holds a healthy lease', async () => {
    const capabilities = resolveGpuToolCapabilities({
      agentId: 'general',
      accessCeiling: 'full',
      delegated: false,
      lease: 'offline',
      orchestratorOnly: true,
      captureScope: true,
    })!;
    const tool = createGpuTool('s', 'p', capabilities);
    const lookup = (ctx: ToolExecutionContext) =>
      tool.execute('list', { discovery: { kind: 'list', limit: 20 } }, undefined, undefined, ctx);
    const opened = context({ agentId: 'general', accessCeiling: 'full' });
    const offline = { ...opened, gpuBinding: freezeGpuTurnBinding(settings) };
    expect((await lookup(offline)).details).toMatchObject({ code: 'GPU_EXECUTION_DENIED' });
    expect((await lookup(opened)).isError).not.toBe(true);
    registerGpuFault({
      sessionId: 's',
      expectedVersion: getGpuContextLease('s')!.version,
      operation: 'test.run',
      nativeArgs: {},
      cause: 'native_failure',
      reason: 'uncertain',
    });
    expect((await lookup(opened)).details).toMatchObject({ code: 'GPU_CONTEXT_QUARANTINED' });
  });

  it('rejects late discovery and live operations after the delegated lease is revoked and reissued', async () => {
    const parent = context();
    const delegation = { parentSessionId: 's', childSessionId: 'child', ownerTurnId: 't' };
    const lease = grantDelegatedLease(delegation);
    const child = {
      ...parent,
      sessionId: 'child',
      agentId: 'executor',
      turnId: 'child-turn',
      accessCeiling: 'read-only' as const,
      gpuBinding: freezeGpuTurnBinding(settings, catalog, lease),
    };
    const tool = createGpuTool('child', 'p', { ...observe, actions: ['preview_status'] });
    const lookup = { discovery: { kind: 'describe', operation: searchActions.name } } as const;
    expect((await tool.execute('before', lookup, undefined, undefined, child)).isError).not.toBe(true);
    expect(revokeDelegatedLease('child', { operationStopped: true })).toBe(true);
    const current = grantDelegatedLease(delegation);
    for (const request of [lookup, { operation: searchActions.name, args: {} }]) {
      const late = await tool.execute('late', request, undefined, undefined, child);
      expect(late.details).toMatchObject({ code: 'GPU_EXECUTION_DENIED' });
    }
    const next = { ...child, gpuBinding: freezeGpuTurnBinding(settings, catalog, current) };
    expect((await tool.execute('after', lookup, undefined, undefined, next)).isError).not.toBe(true);
    expect(native.executeCLI).not.toHaveBeenCalled();
  });

  it('rejects a structurally valid call at the native boundary for an unknown business field', async () => {
    const tool = createGpuTool('s', 'p', observe);
    const request = { operation: searchActions.name, args: { unknown: { id: 'unrecognized' } } };
    expect(validator.validate(toolToDefinition(tool), request)).toEqual(request);
    const result = await tool.execute('invalid', request, undefined, undefined, context());
    expect(result.details).toMatchObject({ code: 'GPU_EXECUTION_DENIED' });
    expect(native.executeCLI).not.toHaveBeenCalled();
  });
});

describe('read-only observation', () => {
  it('runs a catalog read on the owned replay and leaves it at its entry event', async () => {
    const state = replay({ answer: () => ({ matches: [{ event_id: 1248 }] }) });
    const result = await createGpuTool('s', 'p', observe).execute(
      'search',
      { operation: 'event.search_actions', args: {} },
      undefined,
      undefined,
      context(),
    );
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      result: { data: { matches: [{ event_id: 1248 }] } },
      invocation: {
        operation: 'event.search_actions',
        args: { session_id: 'replay' },
        startedAt: expect.any(Number),
        completedAt: expect.any(Number),
      },
      replayState: { activeReplacements: [] },
    });
    expect(calledOperations()).toEqual(['session.get_context', 'event.search_actions', 'session.get_context']);
    expect(state.active).toBe(42);
  });

  it('returns a moved replay to its entry event, and quarantines it when the return cannot be shown', async () => {
    const tool = createGpuTool('s', 'p', observe);
    const request = { operation: 'event.search_actions', args: {} } as const;
    const state = replay({ movesTo: 77 });
    expect((await tool.execute('moved', request, undefined, undefined, context())).isError).not.toBe(true);
    expect(state.active).toBe(42);
    expect(native.executeCLI).toHaveBeenCalledWith(
      'call',
      [
        'event.set_active',
        '--args-json',
        JSON.stringify({ session_id: 'replay', event_id: 42 }),
        '--daemon-context',
        'ctx',
      ],
      expect.anything(),
    );
    expect(getGpuContextLease('s')?.quarantineReason).toBeUndefined();

    replay({ movesTo: 77, restores: false });
    const failed = await tool.execute('unrestored', request, undefined, undefined, context());
    expect(failed.isError).toBe(true);
    expect(failed.details).toMatchObject({ code: 'GPU_RESTORE_UNCONFIRMED' });
    expect(getGpuContextLease('s')?.quarantineReason).toBeDefined();
  });

  it('keeps the replay when GPU Tool rejects a position-only read and the entry is verified unchanged', async () => {
    replay({
      answer: (name) =>
        cli(1, {
          schema_version: '3.0.0',
          ok: false,
          result_kind: name,
          error: { code: 'invalid_argument', category: 'validation', message: 'session_id must have type string' },
        }),
    });
    const failure = await createGpuTool('s', 'p', observe)
      .execute('artifacts', { operation: 'vfs.ls', args: { path: '/artifacts' } }, undefined, undefined, context())
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GpuNativeFailure);
    expect((failure as GpuNativeFailure).deliveryResult?.details).toMatchObject({
      nativeFailure: { code: 'invalid_argument' },
      mainValidation: { preservationVerified: true, leaseState: 'retained', basis: 'position-verified' },
    });
    expect(getGpuContextLease('s')?.quarantineReason).toBeUndefined();
  });

  it('quarantines a read whose replay runtime failed', async () => {
    replay({
      answer: (name) =>
        cli(1, {
          schema_version: '3.0.0',
          ok: false,
          result_kind: name,
          error: { code: 'replay_fatal_error', category: 'runtime', message: 'Connection lost to remote server' },
        }),
    });
    const failure = await createGpuTool('s', 'p', observe)
      .execute('fatal', { operation: 'event.search_actions', args: {} }, undefined, undefined, context())
      .catch((error: unknown) => error);
    expect((failure as GpuNativeFailure).deliveryResult?.details).toMatchObject({
      mainValidation: { preservationVerified: false, leaseState: 'quarantined' },
    });
    expect(getGpuContextLease('s')?.quarantineCause).toMatchObject({
      operation: 'event.search_actions',
      code: 'replay_fatal_error',
    });
  });

  it.each(['shader_debug.start', 'shader.edit_and_replace', 'event.set_active'])(
    'refuses %s without reaching the replay',
    async (name) => {
      replay();
      const result = await createGpuTool('s', 'p', observe).execute(
        'refused',
        { operation: name, args: {} },
        undefined,
        undefined,
        context(),
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(
        /GPU_EXECUTION_DENIED: .*An Executor with full access must run it/,
      );
      expect(native.executeCLI).not.toHaveBeenCalled();
    },
  );

  it('suggests the closest known operations for an unknown operation name', async () => {
    replay();
    const result = await createGpuTool('s', 'p', observe).execute(
      'unknown',
      { operation: 'export.textur', args: {} },
      undefined,
      undefined,
      context(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(
      /unknown operation export\.textur; closest known operations: export\.texture/,
    );
    expect(native.executeCLI).not.toHaveBeenCalled();
  });

  it('discovers only the operations an observation may run, under that view’s own fingerprint', async () => {
    const tool = createGpuTool('s', 'p', observe);
    const listed = await tool.execute(
      'list',
      { discovery: { kind: 'list', limit: 20 } },
      undefined,
      undefined,
      context(),
    );
    const page = JSON.parse((listed.content[0] as { text: string }).text);
    expect(page.data.operations.map((item: { name: string }) => item.name)).toEqual([
      'event.search_actions',
      'vfs.ls',
      'export.texture',
      'artifact.diff_images',
    ]);
    expect(page.fingerprint).not.toBe(context().gpuBinding!.definitionsFingerprint);
    const describeReplacement = await tool.execute(
      'describe',
      { discovery: { kind: 'describe', operation: 'shader.edit_and_replace' } },
      undefined,
      undefined,
      context(),
    );
    expect(describeReplacement.isError).not.toBe(true);
    expect(JSON.parse((describeReplacement.content[0] as { text: string }).text).data.name).toBe(
      'shader.edit_and_replace',
    );
    expect(native.executeCLI).not.toHaveBeenCalled();
  });

  it('chooses every output path itself and returns an exported image without its staging path', async () => {
    replay({
      answer: (_name, args) => {
        fs.writeFileSync(String(args.output_path), ONE_PIXEL_PNG);
        return { saved_path: args.output_path };
      },
    });
    const tool = createGpuTool('s', 'p', observe);
    const given = path.join(workspace, 'a.png');
    const ignored = await tool.execute(
      'chosen-path',
      { operation: 'export.texture', args: { texture_id: 'tex', output_path: given } },
      undefined,
      undefined,
      context(),
    );
    expect(ignored.isError).not.toBe(true);
    const ignoredText = JSON.parse((ignored.content[0] as { text: string }).text);
    expect(ignoredText.notes).toEqual([expect.stringMatching(/^output_path .*a\.png.* was ignored/)]);
    expect(fs.existsSync(given)).toBe(false);

    const request = { operation: 'export.texture', args: { texture_id: 'tex' } } as const;
    const exported = await tool.execute('export', request, undefined, undefined, context());
    expect(exported.isError).not.toBe(true);
    expect(exported.content[1]).toEqual({
      type: 'image',
      data: ONE_PIXEL_PNG.toString('base64'),
      mimeType: 'image/png',
    });
    const text = (exported.content[0] as { text: string }).text;
    expect(JSON.parse(text).result.data.saved_path).toBe('[image 1 returned as an image block]');
    expect(text).not.toContain('gpu-observation-');
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gpu-observation-'))).toEqual([]);

    const blind = await tool.execute('blind', request, undefined, undefined, context({ visionInputMode: 'disabled' }));
    expect(blind.content).toHaveLength(1);
    expect(JSON.parse((blind.content[0] as { text: string }).text).result.data.saved_path).toMatch(
      /does not accept images/,
    );
  });

  it('refuses a protected input, since an observation cannot ask for approval', async () => {
    replay();
    const secret = path.join(workspace, '.env');
    const image = path.join(workspace, 'b.png');
    fs.writeFileSync(secret, 'TOKEN=x');
    fs.writeFileSync(image, ONE_PIXEL_PNG);
    const result = await createGpuTool('s', 'p', observe).execute(
      'protected',
      { operation: 'artifact.diff_images', args: { image_a_path: secret, image_b_path: image } },
      undefined,
      undefined,
      context(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/Protected input/);
    expect(native.executeCLI).not.toHaveBeenCalled();
  });

  it('does not observe the parent while a child holds its lease or while it is quarantined', async () => {
    replay();
    const tool = createGpuTool('s', 'p', observe);
    const request = { operation: 'event.search_actions', args: {} } as const;
    const current = context();
    grantDelegatedLease({ parentSessionId: 's', childSessionId: 'child', ownerTurnId: 'turn' });
    expect((await tool.execute('t', request, undefined, undefined, current)).isError).toBe(true);
    clearGpuContextLeases();
    const next = context();
    registerGpuFault({
      sessionId: 's',
      expectedVersion: getGpuContextLease('s')!.version,
      operation: 'test.run',
      nativeArgs: {},
      cause: 'native_failure',
      reason: 'uncertain',
    });
    expect((await tool.execute('t', request, undefined, undefined, next)).isError).toBe(true);
    expect((await tool.execute('t', request, undefined, undefined, context({ turnId: undefined }))).isError).toBe(true);
    expect(native.executeCLI).not.toHaveBeenCalled();
  });
});

describe('installation queries and preview', () => {
  it('requires a configured binding and runs the installation commands', async () => {
    replay();
    expect((await createGpuTool('s', 'p', observe).execute('t', { action: 'doctor' })).isError).toBe(true);
    const tool = createGpuTool('s', 'p', observe);
    for (const action of ['doctor', 'version', 'enumerate'] as const)
      expect((await tool.execute('t', { action }, undefined, undefined, context())).isError).not.toBe(true);
    expect(native.executeCLI.mock.calls.map(([command, args]) => [command, args ?? []])).toEqual([
      ['doctor', []],
      ['version', ['--json']],
      ['tools', ['list']],
    ]);
  });

  it('records a preview status failure on the owning lease', async () => {
    native.executeCLI.mockResolvedValue(
      cli(1, {
        schema_version: '3.0.0',
        ok: false,
        result_kind: 'session',
        error: { code: 'replay_fatal_error', category: 'runtime', message: 'Connection lost to remote server' },
      }),
    );
    const result = await createGpuTool('s', 'p', observe).execute(
      'preview',
      { action: 'preview_status' },
      undefined,
      undefined,
      context(),
    );
    expect(result.isError).toBe(true);
    expect(getGpuContextLease('s')?.quarantineCause).toMatchObject({ code: 'replay_fatal_error' });
  });

  it.each([
    { action: 'enumerate', args: { action: 'event_list' } },
    { action: 'doctor', gpu: { discovery: { kind: 'list' } } },
    { action: 'capture_select', inputId: '' },
    { action: 'lease_open', capturePath: '/file.rdc' },
  ])('rejects an invalid request without reaching GPU Tool: %j', async (input) => {
    const response = await createGpuTool('s', 'p', control).execute(
      't',
      input as unknown as GpuToolInput,
      undefined,
      undefined,
      context(),
    );
    expect(response.isError).toBe(true);
    expect(native.executeCLI).not.toHaveBeenCalled();
  });
});

describe('approved capture lifecycle', () => {
  it('routes selection only to the main-owned approved General controller', async () => {
    const current = context();
    const select = vi.fn(async () => ({
      changed: true,
      receipt: { uri: 'session://tool-outputs/r.json', expectedHash: `sha256:${'a'.repeat(64)}` },
      current: {
        inputId: 'b',
        contentSha256: 'b'.repeat(64),
        deviceId: 'device',
        native: { eventId: 9 },
        target: null,
      },
    }));
    const restore = vi.fn(async () => ({ changed: false }));
    const restorationStatus = vi.fn(async () => ({
      restored: true,
      original: { inputId: 'a', native: { contextId: 'old', eventId: 42 } },
      current: { inputId: 'a', native: { contextId: 'reopened', eventId: 42 } },
      receipt: { uri: 'session://tool-outputs/baseline.json', expectedHash: `sha256:${'c'.repeat(64)}` },
    }));
    const recover = vi.fn(async () => ({
      changed: true,
      current: {
        inputId: 'b',
        contentSha256: 'b'.repeat(64),
        deviceId: 'device',
        native: { eventId: 9 },
        target: null,
      },
    }));
    const captureControl = { select, restore, recover, restorationStatus } as unknown as ApprovedCaptureController;
    const tool = createGpuTool('s', 'p', control);
    for (const denied of [
      current,
      { ...current, agentId: 'general', accessCeiling: 'read-only' as const, captureControl },
      { ...current, agentId: 'general', accessCeiling: 'full' as const, captureControl, projectId: 'other' },
    ]) {
      expect(
        (await tool.execute('select', { action: 'capture_select', inputId: 'b' }, undefined, undefined, denied))
          .isError,
      ).toBe(true);
    }
    expect(select).not.toHaveBeenCalled();
    const owning = { ...current, agentId: 'general', accessCeiling: 'full' as const, captureControl };
    const selected = await tool.execute(
      'select',
      { action: 'capture_select', inputId: 'b' },
      undefined,
      undefined,
      owning,
    );
    expect(selected.isError).not.toBe(true);
    expect(selected.details).toMatchObject({ current: { inputId: 'b', eventId: 9 }, changed: true });
    expect(select).toHaveBeenCalledWith('b', undefined);
    const restored = await tool.execute('restore', { action: 'capture_restore' }, undefined, undefined, owning);
    expect(restored.details).toEqual({
      action: 'capture_restore',
      changed: false,
      restoration: {
        restored: true,
        original: { inputId: 'a', native: { contextId: 'old', eventId: 42 } },
        current: { inputId: 'a', native: { contextId: 'reopened', eventId: 42 } },
        baselineReceipt: { uri: 'session://tool-outputs/baseline.json', expectedHash: `sha256:${'c'.repeat(64)}` },
        terminalReceiptPending: true,
      },
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(restorationStatus).toHaveBeenCalledOnce();
    const recovered = await tool.execute('recover', { action: 'capture_recover' }, undefined, undefined, owning);
    expect(recovered.details).toMatchObject({ action: 'capture_recover', changed: true, current: { inputId: 'b' } });
    expect(recover).toHaveBeenCalledOnce();
  });

  it('does not report restoration when the post-restore observation differs or fails', async () => {
    const current = context();
    const restorationStatus = vi.fn(async () => ({
      restored: false,
      original: null,
      current: { inputId: 'other' },
      receipt: { uri: 'session://tool-outputs/baseline.json', expectedHash: `sha256:${'c'.repeat(64)}` },
    }));
    const captureControl = {
      restore: vi.fn(async () => ({ changed: true })),
      restorationStatus,
    } as unknown as ApprovedCaptureController;
    const owning = { ...current, agentId: 'general', accessCeiling: 'full' as const, captureControl };
    const tool = createGpuTool('s', 'p', control);
    const observed = await tool.execute('restore', { action: 'capture_restore' }, undefined, undefined, owning);
    expect(observed.details).toMatchObject({
      changed: true,
      restoration: { restored: false, terminalReceiptPending: true },
    });
    restorationStatus.mockRejectedValueOnce(new Error('GPU_RESTORE_UNCONFIRMED: cannot observe current position'));
    const failed = await tool.execute('restore-failed', { action: 'capture_restore' }, undefined, undefined, owning);
    expect(failed.isError).toBe(true);
    expect(failed.details).toMatchObject({ code: 'GPU_RESTORE_UNCONFIRMED' });
  });
});
