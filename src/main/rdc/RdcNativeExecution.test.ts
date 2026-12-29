import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RDC_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { createRdcTool } from '../agent-runtime/orchestration/RdcTool';
import { rdcInstallationFiles } from '../platform/rdcLayout';
import { isolatedRdcTools } from '../testing/isolatedRdcTools';
import { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { assertExecutionEvidence } from '../investigation/investigationExecutionEvidence';
import { recordedExperiment } from '../testing/investigationTestFixtures';
import { RdcExecutionReceipts } from './RdcExecutionReceipts';
import { rdcCliInvokerService } from './RdcCliInvokerService';
import { parseRdcNativeResult } from './RdcNativeProtocol';
import { resolveRdcToolCapabilities } from './RdcToolCapabilities';
import { freezeRdcTurnBinding } from './RdcTurnBindings';
import { setRdcRuntimeContextForSession, getRdcContextLease } from './RdcRuntimeContextRegistry';
import type { InvestigationContentRef, ExperimentRecord } from '@shared/types/renderdocInvestigation';

const state = vi.hoisted(() => ({ receipts: null as RdcExecutionReceipts | null }));
vi.mock('./RdcExecutionReceipts', async (original) => ({
  ...(await original<typeof import('./RdcExecutionReceipts')>()),
  rdcExecutionReceipts: {
    prepare: () => state.receipts!.prepare(),
    write: (...args: Parameters<RdcExecutionReceipts['write']>) => state.receipts!.write(...args),
    list: (sessionId: string) => state.receipts!.list(sessionId),
    listEach: (sessionId: string) => state.receipts!.listEach(sessionId),
  },
}));
const root = process.env.RDC_NATIVE_TOOLS_ROOT;
const fixture = process.env.RDC_NATIVE_CAPTURE;
const enabled = Boolean(root && fixture && process.env.RDC_NATIVE_ALLOW_MUTATION === '1');
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function cleanupNativeTestDirectory(directory: string, testRoot: string): void {
  if (path.dirname(path.resolve(directory)) !== testRoot)
    throw new Error('Refusing cleanup outside the owned test root');
  rmSync(directory, { recursive: true, force: true });
}

describe.skipIf(!enabled)('native process execution and signed A-B-A (explicit disposable capture)', () => {
  it('changes actual pixels, rolls back, and verifies main-issued receipts', { timeout: 180_000 }, async () => {
    // Paths come from the host layout, so the same test runs on Windows and Linux installations.
    const files = rdcInstallationFiles(root!);
    const testRoot = path.join(root!, 'intermediate', 'tool-convergence-tests', 'agent');
    mkdirSync(testRoot, { recursive: true });
    const directory = mkdtempSync(path.join(testRoot, 'native-receipts-'));
    const nativeEnv = isolatedRdcTools(directory);
    const capture = path.join(directory, 'fixture-copy.rdc');
    copyFileSync(fixture!, capture);
    const before = hash(fixture!);
    const contextId = 'qa-receipt-' + randomUUID().slice(0, 12);
    const sessionId = 'qa-session-' + randomUUID();
    const settings = {
      ...DEFAULT_RDC_CLI_INVOKER,
      enabled: true,
      command: files.python,
      argsPrefix: [files.entry],
      env: nativeEnv,
      noProgressTimeoutMs: 60_000,
    };
    const resolver = new SessionArtifactResolver({ resolveSessionPath: (id) => (id === sessionId ? directory : null) });
    const receipts = new RdcExecutionReceipts(resolver, () => 'isolated-integration-signing-key');
    state.receipts = receipts;
    const native = async (command: string, args: string[] = []) =>
      parseRdcNativeResult(
        await rdcCliInvokerService.executeCLI(command, [...args, '--daemon-context', contextId], { settings }),
      );
    let replaySessionId = '';
    let evidence: NonNullable<ExperimentRecord['executionEvidence']> | undefined;
    try {
      const opened = await native('capture', ['open', '--file', capture]);
      replaySessionId = String(opened.data.session_id);
      const eventId = Number(opened.data.active_event_id);
      setRdcRuntimeContextForSession(
        sessionId,
        {
          contextId,
          runtimeOwner: 'qa-native',
          ownerLeaseId: 'qa-native-lease',
          replaySessionId,
          captureFileId: String(opened.data.capture_file_id),
          backend: 'local',
          updatedAt: Date.now(),
        },
        { projectId: 'qa-project' },
      );
      const context = {
        workspaceRoot: directory,
        projectRootPath: directory,
        projectId: 'qa-project',
        sessionId,
        turnId: 'qa-turn',
        agentId: 'general',
        accessCeiling: 'full' as const,
        rdcBinding: freezeRdcTurnBinding(
          settings,
          (await rdcCliInvokerService.loadCatalog(settings, true)).tools,
          getRdcContextLease(sessionId),
        ),
      };
      const capabilities = resolveRdcToolCapabilities({
        agentId: context.agentId,
        accessCeiling: context.accessCeiling,
        delegated: false,
        lease: 'owned',
        orchestratorOnly: false,
        captureScope: false,
      });
      expect(capabilities?.operations).toBe('execute');
      const tool = createRdcTool(sessionId, context.projectId, capabilities!);
      const invoke = async (phase: string, operation: string, args: Record<string, unknown>) => {
        const result = await tool.execute(
          phase,
          { operation, args, experimentId: 'qa-aba' },
          undefined,
          undefined,
          context,
        );
        expect(result.isError).not.toBe(true);
        return result.details!.receipt as InvestigationContentRef;
      };
      const action = await native('event', ['show', '--event-id', String(eventId)]);
      const outputs = (action.data.action as { outputs: string[] }).outputs;
      const textureId = outputs.find((id) => id !== 'ResourceId::0');
      expect(textureId).toBeTruthy();
      const measure = async (phase: string) => {
        const outputPath = path.join(directory, phase + '.png');
        const receipt = await invoke(phase, 'rd.export.texture', {
          event_id: eventId,
          texture_id: textureId,
          output_path: outputPath,
          file_format: 'png',
        });
        return { receipt, imageHash: hash(outputPath) };
      };
      const { receipt: baseline, imageHash: baselineHash } = await measure('baseline');
      const intervention = await invoke('intervention', 'rd.shader.edit_and_replace', {
        event_id: eventId,
        stage: 'ps',
        source_encoding: 'glsl',
        entry: 'main',
        preserve_outputs: false,
        source_text:
          '#version 450\nlayout(location=0) out vec4 outColor;\nvoid main(){outColor=vec4(1.0,0.0,1.0,1.0);}',
      });
      const replacementId = receipts.read(sessionId, intervention).result.replacement_id;
      const { receipt: variant, imageHash: variantHash } = await measure('variant');
      const rollback = await invoke('rollback', 'rd.shader.revert_replacement', { replacement_id: replacementId });
      const { receipt: restored, imageHash: restoredHash } = await measure('restored');
      evidence = { baseline, intervention, variant, rollback, restored };
      assertExecutionEvidence(
        sessionId,
        {
          ...recordedExperiment({
            experimentId: 'qa-aba',
            hypothesisClaimId: 'qa-hypothesis',
            baselineWorldStateId: 'qa-baseline',
            variantWorldStateId: 'qa-variant',
            restoredWorldStateId: 'qa-restored',
            verifyEvidenceIds: ['qa-visual-restored'],
          }),
          executionEvidence: evidence,
        },
        receipts,
      );
      expect(variantHash).not.toBe(baselineHash);
      expect(restoredHash).toBe(baselineHash);
      writeFileSync(
        path.join(directory, 'validation.json'),
        JSON.stringify(
          { contextId, sessionId, evidence, baselineHash, variantHash, restoredHash, sourceHash: before },
          null,
          2,
        ),
      );
      if (process.env.RDC_NATIVE_EXECUTION_OUTPUT) {
        const output = path.resolve(process.env.RDC_NATIVE_EXECUTION_OUTPUT);
        mkdirSync(output, { recursive: true });
        for (const name of ['validation.json', 'baseline.png', 'variant.png', 'restored.png']) {
          copyFileSync(path.join(directory, name), path.join(output, name));
        }
        cpSync(path.join(directory, 'session-artifacts', 'tool-outputs'), path.join(output, 'tool-outputs'), {
          recursive: true,
        });
      }
      console.info('Native signed execution verified:', directory);
    } finally {
      try {
        if (replaySessionId) {
          const list = await native('call', [
            'rd.shader.list_replacements',
            '--args-json',
            JSON.stringify({ session_id: replaySessionId }),
          ]);
          for (const replacement of (list.data.replacements ?? []) as Array<{ replacement_id: string }>) {
            await native('call', [
              'rd.shader.revert_replacement',
              '--args-json',
              JSON.stringify({ session_id: replaySessionId, replacement_id: replacement.replacement_id }),
            ]);
          }
        }
      } finally {
        await native('context', ['clear']);
        await native('daemon', ['stop']);
        setRdcRuntimeContextForSession(sessionId, null);
        state.receipts = null;
        expect(hash(fixture!)).toBe(before);
        expect(hash(capture)).toBe(before);
        cleanupNativeTestDirectory(directory, testRoot);
      }
    }
  });
});
