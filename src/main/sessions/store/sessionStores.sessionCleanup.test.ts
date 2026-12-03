import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { prepareTerminalAppend } from './ConversationTerminalAppend';
import type { ConversationMessage } from '@shared/types/conversation';
import type { SessionContextTurnEntry } from '../../agent-runtime/context/SessionContextJournal';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-session-cleanup-'));
afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

vi.mock('electron', () => ({
  app: { getPath: () => process.cwd() },
}));

vi.mock('../../runtime/AppPathService', () => {
  const appStateRoot = path.join(tempRoot, 'state');
  const paths = {
    appStateRoot,
    projectsPath: path.join(appStateRoot, 'projects'),
    sessionsPath: path.join(appStateRoot, 'sessions'),
    tasksPath: path.join(appStateRoot, 'tasks'),
    tracesPath: path.join(appStateRoot, 'traces'),
    llmCallsPath: path.join(appStateRoot, 'llm-calls'),
    secretsPath: path.join(tempRoot, 'secrets'),
    logsPath: path.join(tempRoot, 'logs'),
    logPath: path.join(tempRoot, 'logs', 'app.log'),
    capturePreviewsPath: path.join(tempRoot, 'capture-previews'),
    profileStatePath: path.join(appStateRoot, 'profile'),
    knowledgePath: path.join(appStateRoot, 'knowledge'),
  };
  for (const dir of Object.values(paths)) {
    if (typeof dir === 'string' && !dir.endsWith('.log')) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  fs.mkdirSync(path.join(tempRoot, 'project-root'), { recursive: true });
  return {
    appPathService: {
      getAppStatePaths: () => paths,
      getUserDataRoot: () => tempRoot,
      getRuntimePaths: () => ({ userDataRoot: tempRoot, ...paths }),
      getProjectRdcPaths: (projectRoot: string) => ({
        projectRoot,
        projectRdcRoot: path.join(projectRoot, '.rdc-agent'),
        projectMetadataPath: path.join(projectRoot, '.rdc-agent', 'project.yaml'),
        gitignorePath: path.join(projectRoot, '.rdc-agent', '.gitignore'),
        agentsPath: path.join(projectRoot, '.rdc-agent', 'agents'),
        skillsPath: path.join(projectRoot, '.rdc-agent', 'skills'),
        mcpPath: path.join(projectRoot, '.rdc-agent', 'mcp'),
        hooksPath: path.join(projectRoot, '.rdc-agent', 'hooks'),
        policiesPath: path.join(projectRoot, '.rdc-agent', 'policies'),
        knowledgePath: path.join(projectRoot, '.rdc-agent', 'knowledge'),
        memoryPath: path.join(projectRoot, '.rdc-agent', 'memory'),
        inputsPath: path.join(projectRoot, '.rdc-agent', 'inputs'),
        artifactsPath: path.join(projectRoot, '.rdc-agent', 'artifacts'),
      }),
      initializeProjectRdc: (projectRoot: string) => {
        const projectPaths = {
          projectRoot,
          projectRdcRoot: path.join(projectRoot, '.rdc-agent'),
          projectMetadataPath: path.join(projectRoot, '.rdc-agent', 'project.yaml'),
          gitignorePath: path.join(projectRoot, '.rdc-agent', '.gitignore'),
          agentsPath: path.join(projectRoot, '.rdc-agent', 'agents'),
          skillsPath: path.join(projectRoot, '.rdc-agent', 'skills'),
          mcpPath: path.join(projectRoot, '.rdc-agent', 'mcp'),
          hooksPath: path.join(projectRoot, '.rdc-agent', 'hooks'),
          policiesPath: path.join(projectRoot, '.rdc-agent', 'policies'),
          knowledgePath: path.join(projectRoot, '.rdc-agent', 'knowledge'),
          memoryPath: path.join(projectRoot, '.rdc-agent', 'memory'),
          inputsPath: path.join(projectRoot, '.rdc-agent', 'inputs'),
          artifactsPath: path.join(projectRoot, '.rdc-agent', 'artifacts'),
        };
        for (const dir of [
          projectPaths.projectRdcRoot,
          projectPaths.agentsPath,
          projectPaths.skillsPath,
          projectPaths.mcpPath,
          projectPaths.hooksPath,
          projectPaths.policiesPath,
          projectPaths.knowledgePath,
          projectPaths.memoryPath,
          projectPaths.inputsPath,
          projectPaths.artifactsPath,
        ]) {
          fs.mkdirSync(dir, { recursive: true });
        }
        return projectPaths;
      },
    },
  };
});

describe('session stores: session locations', () => {
  it('finds a session again without the registry, and follows moves, removals and project changes', async () => {
    const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore } = await import('./sessionStores');
    const root = (name: string) => {
      const dir = path.join(tempRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const first = await projectWorkspaceStore.createProject(root('location-first'));
    const second = await projectWorkspaceStore.createProject(root('location-second'));
    const session = sessionRecordStore.createSession(first.projectId, 'Located');
    const locate = (sessionId: string) => sessionRecordStore.findSessionLocation(sessionId);

    expect(locate(session.sessionId)).toMatchObject({
      project: { projectId: first.projectId },
      sessionPath: session.sessionPath,
    });
    const registryReads = vi.spyOn(projectWorkspaceStore, 'readRegistry');
    try {
      expect(locate(session.sessionId)?.sessionPath).toBe(session.sessionPath);
      conversationHistoryStore.appendConversationMessage(session.sessionId, {
        id: 'located-user',
        turnId: 'located-turn',
        role: 'user',
        content: 'hi',
        sessionId: session.sessionId,
        projectId: first.projectId,
        createdAt: 1,
      });
      expect(registryReads).not.toHaveBeenCalled();

      // Moved on disk into the other project's sessions directory.
      const movedPath = path.join(projectWorkspaceStore.getProjectSessionsRoot(second), session.sessionId);
      fs.renameSync(session.sessionPath, movedPath);
      expect(locate(session.sessionId)).toMatchObject({
        project: { projectId: second.projectId },
        sessionPath: movedPath,
      });

      projectWorkspaceStore.renameProject(second.projectId, 'Renamed second');
      expect(locate(session.sessionId)?.project.name).toBe('Renamed second');

      sessionRecordStore.removeSession(session.sessionId);
      expect(locate(session.sessionId)).toBeNull();

      const removedOnDisk = sessionRecordStore.createSession(first.projectId, 'Removed on disk');
      expect(locate(removedOnDisk.sessionId)).not.toBeNull();
      fs.rmSync(removedOnDisk.sessionPath, { recursive: true, force: true });
      expect(locate(removedOnDisk.sessionId)).toBeNull();

      // Removing a project keeps its session directories, but its sessions are no longer found.
      const orphaned = sessionRecordStore.createSession(first.projectId, 'Orphaned');
      expect(locate(orphaned.sessionId)).not.toBeNull();
      projectWorkspaceStore.removeProject(first.projectId);
      expect(fs.existsSync(path.join(orphaned.sessionPath, 'session.json'))).toBe(true);
      expect(locate(orphaned.sessionId)).toBeNull();
    } finally {
      registryReads.mockRestore();
    }
  });
});

describe('sessionRecordStore.removeSession side-channel cleanup', () => {
  it('removes tasks, llm-calls, and matching trace run files for the session', async () => {
    const { projectWorkspaceStore, sessionRecordStore } = await import('./sessionStores');
    // The process composition root binds the agent runtime's per-session files as removal side channels.
    const { requestSnapshotStore } = await import('../../agent-runtime/prompt/RequestSnapshotStore');
    const { removeSessionTasks } = await import('../../agent-runtime/tasks/sessionTaskStore');
    sessionRecordStore.addSideChannels(requestSnapshotStore);
    sessionRecordStore.addSideChannels({ removeSession: removeSessionTasks });
    const { appPathService } = await import('../../runtime/AppPathService');
    const paths = appPathService.getAppStatePaths();

    const project = await projectWorkspaceStore.createProject(path.join(tempRoot, 'project-root'));
    const session = sessionRecordStore.createSession(project.projectId, 'Cleanup Session');
    const run = await sessionRecordStore.createRun({
      caseId: session.sessionId,
      sessionId: session.sessionId,
      capturePaths: [],
      profileId: 'debugger',
    });
    const runId = run.runId;

    const taskDir = path.join(paths.tasksPath, session.sessionId);
    const childTaskDir = path.join(paths.tasksPath, `${session.sessionId}__subagent__child`);
    const nestedTaskDir = path.join(paths.tasksPath, `${session.sessionId}__subagent__child__subagent__nested`);
    const unrelatedTaskDir = path.join(paths.tasksPath, `${session.sessionId}__subagent_other`);
    const llmDir = path.join(paths.llmCallsPath, session.sessionId);
    const childLlmDir = path.join(paths.llmCallsPath, `${session.sessionId}--subagent--child`);
    const nestedLlmDir = path.join(paths.llmCallsPath, `${session.sessionId}--subagent--child--subagent--nested`);
    const unrelatedLlmDir = path.join(paths.llmCallsPath, `${session.sessionId}--subagent-other`);
    const runFile = path.join(paths.tracesPath, 'runs', `${runId}.json`);
    const eventFile = path.join(paths.tracesPath, 'events', `${runId}.jsonl`);
    const sequenceFile = path.join(paths.tracesPath, 'events', `${runId}.seq.lock`);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.mkdirSync(childTaskDir, { recursive: true });
    fs.mkdirSync(nestedTaskDir, { recursive: true });
    fs.mkdirSync(unrelatedTaskDir, { recursive: true });
    fs.mkdirSync(llmDir, { recursive: true });
    fs.mkdirSync(childLlmDir, { recursive: true });
    fs.mkdirSync(nestedLlmDir, { recursive: true });
    fs.mkdirSync(unrelatedLlmDir, { recursive: true });
    fs.mkdirSync(path.dirname(runFile), { recursive: true });
    fs.mkdirSync(path.dirname(eventFile), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'task.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(childTaskDir, 'task.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(nestedTaskDir, 'task.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(unrelatedTaskDir, 'task.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(llmDir, 'snap.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(childLlmDir, 'snap.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(nestedLlmDir, 'snap.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(unrelatedLlmDir, 'snap.json'), '{}', 'utf8');
    fs.writeFileSync(runFile, '{}', 'utf8');
    fs.writeFileSync(eventFile, '', 'utf8');
    fs.writeFileSync(sequenceFile, '1', 'utf8');

    sessionRecordStore.removeSession(session.sessionId);

    expect(fs.existsSync(session.sessionPath)).toBe(false);
    expect(fs.existsSync(taskDir)).toBe(false);
    expect(fs.existsSync(childTaskDir)).toBe(false);
    expect(fs.existsSync(nestedTaskDir)).toBe(false);
    expect(fs.existsSync(unrelatedTaskDir)).toBe(true);
    expect(fs.existsSync(llmDir)).toBe(false);
    expect(fs.existsSync(childLlmDir)).toBe(false);
    expect(fs.existsSync(nestedLlmDir)).toBe(false);
    expect(fs.existsSync(unrelatedLlmDir)).toBe(true);
    expect(fs.existsSync(runFile)).toBe(false);
    expect(fs.existsSync(eventFile)).toBe(false);
    expect(fs.existsSync(sequenceFile)).toBe(false);
  });

  it('rejects a linked child Task scope before deleting the owning Task scope', async () => {
    const { appPathService } = await import('../../runtime/AppPathService');
    const { removeSessionTasks } = await import('../../agent-runtime/tasks/sessionTaskStore');
    const base = appPathService.getAppStatePaths().tasksPath;
    const own = path.join(base, 'sess_linked_scope');
    const target = path.join(tempRoot, 'foreign-task-data');
    const link = path.join(base, 'sess_linked_scope__subagent__child');
    fs.mkdirSync(own, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'keep.txt'), 'untouched');
    fs.symlinkSync(target, link, 'junction');
    try {
      expect(() => removeSessionTasks('sess_linked_scope')).toThrow('TASK_SCOPE_NOT_DIRECTORY');
      expect(fs.existsSync(own)).toBe(true);
      expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('untouched');
    } finally {
      fs.unlinkSync(link);
      fs.rmSync(own, { recursive: true, force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it('keeps a new session invisible until its prepared turn is atomically committed', async () => {
    const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore } = await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'staged-project-root');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const sourcePath = path.join(tempRoot, 'staged-attachment.txt');
    fs.writeFileSync(sourcePath, 'attachment', 'utf8');
    const staged = sessionRecordStore.beginStagedConversationSession(
      project.projectId,
      'Prepared turn',
      [sourcePath],
      'request-staged',
      'turn-staged',
    );

    expect(sessionRecordStore.listSessions(project.projectId)).toEqual([]);
    expect(fs.existsSync(staged.finalPath)).toBe(false);

    const preparedContext = {
      requestId: 'request-staged',
      turnId: 'turn-staged',
      route: {
        providerId: 'provider',
        adapterId: 'openai-responses',
        selectedModelId: 'model',
        effectiveModelId: 'model-fast',
        protocol: 'OpenAIResponses',
        catalogRevision: 'catalog-1',
        routeRevision: 'route-1',
        bindingIds: ['fast:model-fast'],
      },
      wirePatch: { headers: {}, body: {} },
      controls: { reasoningLevel: 'high' as const, maxContextMode: false, fastModel: true },
      contextMode: 'normal' as const,
      preparedInputTokens: 10,
      uncompactedInputTokens: 10,
      promptBudgetTokens: 100,
      contextWindowTokens: 128,
      maxOutputTokens: 28,
      compactionThresholdTokens: 80,
      usagePercent: 10,
      breakdown: [],
      compactionApplied: false,
      filteredArtifactCount: 0,
      continuation: {
        executionFingerprint: 'test-execution',
        strategy: 'semantic-replay' as const,
        replayedArtifactCount: 0,
        droppedArtifactCount: 0,
        decisionCounts: [],
      },
      derivedContext: { status: 'none' as const, compactedTurnCount: 0 },
      cache: {
        enabled: false,
        mode: 'none' as const,
        keyCarrier: 'none' as const,
        breakpointCarrier: 'none' as const,
        ttl: 'none' as const,
        breakpoint: 'none' as const,
        stableTokenEstimate: 0,
        stableSegmentCount: 0,
        providerReported: false,
        reason: 'test fixture',
      },
      preparedAt: 1,
    };
    const user: ConversationMessage = {
      id: 'user-staged',
      requestId: 'request-staged',
      turnId: 'turn-staged',
      sessionId: staged.session.sessionId,
      projectId: project.projectId,
      role: 'user',
      content: 'hello',
      createdAt: 1,
      preparedContext,
      attachments: staged.attachments,
    };
    const assistant: ConversationMessage = {
      id: 'assistant-staged',
      requestId: 'request-staged',
      turnId: 'turn-staged',
      sessionId: staged.session.sessionId,
      projectId: project.projectId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: 2,
      preparedContext,
    };
    sessionRecordStore.commitStagedConversationSession(staged, [user, assistant], null);

    expect(sessionRecordStore.listSessions(project.projectId)).toHaveLength(1);
    expect(conversationHistoryStore.readConversationHistory(staged.session.sessionId)).toEqual([
      { ...user, workTrace: null },
      { ...assistant, workTrace: null },
    ]);
    expect(conversationHistoryStore.listSessionAttachments(staged.session.sessionId)).toHaveLength(1);
    expect(fs.readFileSync(staged.attachments[0]!.filePath, 'utf8')).toBe('attachment');
  });

  it('recovers a prepared existing-session commit without leaving orphan attachments or messages', async () => {
    const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore } = await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'recover-project-root');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Recover turn');
    const sourcePath = path.join(tempRoot, 'recover-attachment.txt');
    fs.writeFileSync(sourcePath, 'pending', 'utf8');

    const pending = conversationHistoryStore.beginExistingConversationTurnCommit(
      session.sessionId,
      [sourcePath],
      'request-recover',
      'turn-recover',
    );
    expect(conversationHistoryStore.listSessionAttachments(session.sessionId)).toHaveLength(1);
    expect(fs.existsSync(pending.attachments[0]!.filePath)).toBe(true);

    await projectWorkspaceStore.initializeWorkspace();

    expect(conversationHistoryStore.listSessionAttachments(session.sessionId)).toEqual([]);
    expect(conversationHistoryStore.readConversationHistory(session.sessionId)).toEqual([]);
    expect(fs.existsSync(pending.attachments[0]!.filePath)).toBe(false);
    expect(fs.existsSync(path.join(session.sessionPath, 'turn-commit.json'))).toBe(false);
  });

  it('refuses to change kind, mission, or profileId after createRun', async () => {
    const { projectWorkspaceStore, sessionRecordStore } = await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'immutable-run-root');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Immutable run');
    const run = await sessionRecordStore.createRun({
      caseId: session.sessionId,
      sessionId: session.sessionId,
      capturePaths: [],
      profileId: 'debugger',
      completionContract: 'investigation-report',
      investigationMission: 'debugger',
    });
    await sessionRecordStore.updateRun(session.sessionId, run.runId, {
      kind: 'conversation',
      mission: 'optimizer',
      profileId: 'general',
      status: 'completed',
    });
    const updated = await sessionRecordStore.readRun(session.sessionId, run.runId);
    expect(updated?.kind).toBe('mission');
    expect(updated?.profileId).toBe('debugger');
    expect((updated as { mission?: string } | null)?.mission).toBe('debugger');
    expect(updated?.status).toBe('completed');
  });

  it('rejects non-empty conversation captures on updateRun', async () => {
    const { projectWorkspaceStore, sessionRecordStore } = await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'conversation-captures-root');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Conversation captures');
    const run = await sessionRecordStore.createRun({
      caseId: session.sessionId,
      sessionId: session.sessionId,
      capturePaths: [],
      profileId: 'general',
    });
    await expect(
      sessionRecordStore.updateRun(session.sessionId, run.runId, {
        captures: [{ id: 'cap', filePath: 'a.rdc', role: 'primary', backendHint: 'local', status: 'pending' }],
      }),
    ).rejects.toThrow(/CONVERSATION_RUN_CAPTURES_FORBIDDEN/);
    const persisted = await sessionRecordStore.readRun(session.sessionId, run.runId);
    expect(persisted?.captures).toEqual([]);
  });

  it('appends action events without a format version and refuses a stored event that still carries one', async () => {
    const { projectWorkspaceStore, sessionRecordStore } = await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'action-chain-root');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Action chain');
    const event = sessionRecordStore.createActionEvent({
      runId: 'run-a',
      sessionId: session.sessionId,
      agentId: 'general',
      eventType: 'user_message',
      status: 'ok',
      payload: { content: 'hi' },
    });
    await sessionRecordStore.appendActionEvent(session.sessionId, event);
    expect(await sessionRecordStore.readActionChain(session.sessionId)).toEqual([event]);
    expect(event).not.toHaveProperty('schema_version');

    const chain = sessionRecordStore.getActionChainPath(session.sessionId);
    fs.writeFileSync(chain, `${JSON.stringify({ ...event, schema_version: '2' })}\n`, 'utf8');
    await expect(sessionRecordStore.readActionChain(session.sessionId)).rejects.toThrow();
  });
});
function makeTerminalContextEntry(): SessionContextTurnEntry {
  return {
    turnId: 'turn-terminal',
    userMessageId: 'user-terminal',
    assistantMessageId: 'assistant-terminal',
    branchId: 'branch-root',
    agentId: 'ask',
    executionIdentity: {
      providerId: 'openai',
      credentialScopeHash: 'credential-scope',
      endpointHash: 'endpoint',
      protocolFamily: 'OpenAIResponses',
      protocolDialect: 'OpenAIResponses',
      protocolVersion: 'v1',
      catalogRevision: 'catalog-a',
      routeRevision: 'route-a',
      selectedModelId: 'gpt-5',
      effectiveModelId: 'gpt-5',
      canonicalModelId: 'gpt-5',
      modelSnapshotId: 'model-snapshot',
      compatibilityGroup: 'openai-responses-family',
      bindingIds: [],
      variantKey: 'default',
      reasoningMode: 'off',
      contextMode: 'normal',
      stateMode: 'local-stateless',
      artifactFormat: 'none',
      artifactVersion: 'none',
      contractHash: 'contract',
      toolLoopPhase: 'terminal',
      fingerprint: 'execution-fingerprint',
    },
    controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
    status: 'complete',
    messages: [
      { role: 'user', content: 'question', timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'final answer' }],
        model: 'gpt-5',
        provider: 'openai',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        stopReason: 'stop',
        timestamp: 2,
      },
    ],
    createdAt: 1,
    completedAt: 2,
  };
}

describe('conversationHistoryStore terminal transaction', () => {
  it('keeps compaction progress across short turns after append-only terminal commits', async () => {
    const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore, sessionContextStore } =
      await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'terminal-compaction-progress');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Short terminal turns');
    for (let turn = 0; turn < 6; turn += 1) {
      const base = {
        sessionId: session.sessionId,
        projectId: project.projectId,
        turnId: `turn-${turn}`,
        requestId: `request-${turn}`,
        createdAt: turn * 100,
      };
      conversationHistoryStore.appendConversationMessage(session.sessionId, {
        ...base,
        id: `user-${turn}`,
        role: 'user',
        content: 'question',
      });
      const assistant: ConversationMessage = {
        ...base,
        id: `assistant-${turn}`,
        role: 'assistant',
        content: '',
        status: 'streaming',
      };
      conversationHistoryStore.appendConversationMessage(session.sessionId, assistant);
      for (let delta = 1; delta <= 20; delta += 1) {
        conversationHistoryStore.appendConversationMessage(session.sessionId, {
          ...assistant,
          content: `part-${delta}`,
          updatedAt: base.createdAt + delta,
        });
      }
      conversationHistoryStore.commitConversationTerminal(
        session.sessionId,
        base.requestId,
        base.turnId,
        { ...assistant, content: 'final', status: 'complete', updatedAt: base.createdAt + 21 },
        {
          ...makeTerminalContextEntry(),
          turnId: base.turnId,
          userMessageId: `user-${turn}`,
          assistantMessageId: assistant.id,
        },
      );
      // Compaction runs after the event that crossed the threshold, as it does between real streaming events.
      await new Promise((resolve) => setImmediate(resolve));
    }
    const history = conversationHistoryStore.readConversationHistory(session.sessionId);
    const raw = fs.readFileSync(path.join(session.sessionPath, 'conversation.jsonl'), 'utf8').trim().split('\n');
    expect(history).toHaveLength(12);
    expect(
      history.filter((message) => message.role === 'assistant').every((message) => message.content === 'final'),
    ).toBe(true);
    expect(raw.length).toBeLessThan(history.length + 24);
    expect(sessionContextStore.readSessionContextJournal(session.sessionId)).toHaveLength(6);
  });

  it('compacts only at turn end and retries a blocked compaction at the next turn end', async () => {
    const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore, storageIo } =
      await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'terminal-compaction-busy');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Busy terminal compaction');
    const conversationPath = conversationHistoryStore.getConversationPath(session.sessionId);
    const write = storageIo.writeJsonlAtomic.bind(storageIo);
    let blocked = 0;
    const writeSpy = vi.spyOn(storageIo, 'writeJsonlAtomic').mockImplementation((filePath, records) => {
      if (filePath === conversationPath && blocked === 0) {
        blocked += 1;
        throw Object.assign(new Error('reader holds conversation journal'), { code: 'EBUSY' });
      }
      return write(filePath, records);
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lineCount = () => fs.readFileSync(conversationPath, 'utf8').trim().split('\n').length;
    try {
      for (let turn = 0; turn < 2; turn += 1) {
        const base = {
          sessionId: session.sessionId,
          projectId: project.projectId,
          turnId: `turn-${turn}`,
          requestId: `request-${turn}`,
          createdAt: turn * 100,
        };
        const assistant: ConversationMessage = {
          ...base,
          id: `assistant-${turn}`,
          role: 'assistant',
          content: '',
          status: 'streaming',
        };
        conversationHistoryStore.appendConversationMessage(session.sessionId, assistant);
        for (let delta = 1; delta <= 30; delta += 1) {
          conversationHistoryStore.appendConversationMessage(session.sessionId, {
            ...assistant,
            content: `part-${delta}`,
            updatedAt: base.createdAt + delta,
          });
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(writeSpy).toHaveBeenCalledTimes(turn);
        conversationHistoryStore.commitConversationTerminal(
          session.sessionId,
          base.requestId,
          base.turnId,
          { ...assistant, content: 'final', status: 'complete', updatedAt: base.createdAt + 31 },
          { ...makeTerminalContextEntry(), turnId: base.turnId, assistantMessageId: assistant.id },
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(writeSpy).toHaveBeenCalledTimes(turn + 1);
      }
      expect(warning).toHaveBeenCalledTimes(1);
      expect(lineCount()).toBe(2);
      const history = conversationHistoryStore.readConversationHistory(session.sessionId);
      expect(history.map((message) => message.content)).toEqual(['final', 'final']);
    } finally {
      writeSpy.mockRestore();
      warning.mockRestore();
    }
  });

  it.each(['prepared', 'committing', 'committed'] as const)(
    'recovers bounded %s WAL without replay duplicates',
    async (phase) => {
      const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore, sessionContextStore } =
        await import('./sessionStores');
      const projectRoot = path.join(tempRoot, `bounded-terminal-${phase}`);
      fs.mkdirSync(projectRoot, { recursive: true });
      const project = await projectWorkspaceStore.createProject(projectRoot);
      const session = sessionRecordStore.createSession(project.projectId, phase);
      const assistant: ConversationMessage = {
        id: 'assistant-terminal',
        requestId: 'request-terminal',
        turnId: 'turn-terminal',
        sessionId: session.sessionId,
        projectId: project.projectId,
        role: 'assistant',
        content: 'partial',
        status: 'streaming',
        createdAt: 1,
        updatedAt: 2,
      };
      conversationHistoryStore.writeConversationHistory(session.sessionId, [assistant]);
      const terminal: ConversationMessage = { ...assistant, content: 'final', status: 'complete', updatedAt: 1 };
      const wal = prepareTerminalAppend(
        session.sessionPath,
        'request-terminal',
        'turn-terminal',
        terminal,
        makeTerminalContextEntry(),
        true,
        true,
      );
      fs.appendFileSync(
        path.join(session.sessionPath, 'conversation.jsonl'),
        Buffer.from(wal.history.append).subarray(0, 17),
      );
      fs.writeFileSync(path.join(session.sessionPath, 'terminal-commit.json'), JSON.stringify({ ...wal, phase }));
      await projectWorkspaceStore.initializeWorkspace();
      await projectWorkspaceStore.initializeWorkspace();
      const history = conversationHistoryStore.readConversationHistory(session.sessionId);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        content: phase === 'prepared' ? 'partial' : 'final',
        status: phase === 'prepared' ? 'streaming' : 'complete',
      });
      expect(sessionContextStore.readSessionContextJournal(session.sessionId)).toHaveLength(
        phase === 'prepared' ? 0 : 1,
      );
      expect(fs.existsSync(path.join(session.sessionPath, 'terminal-commit.json'))).toBe(false);
    },
  );

  it('commits the terminal message and context journal as one durable snapshot', async () => {
    const { projectWorkspaceStore, sessionRecordStore, conversationHistoryStore, sessionContextStore } =
      await import('./sessionStores');
    const projectRoot = path.join(tempRoot, 'terminal-commit-project');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const session = sessionRecordStore.createSession(project.projectId, 'Terminal commit');
    const user: ConversationMessage = {
      id: 'user-terminal',
      requestId: 'request-terminal',
      turnId: 'turn-terminal',
      sessionId: session.sessionId,
      projectId: project.projectId,
      branchId: 'branch-root',
      role: 'user',
      content: 'question',
      status: 'complete',
      createdAt: 1,
      updatedAt: 1,
    };
    const draft: ConversationMessage = {
      id: 'assistant-terminal',
      requestId: 'request-terminal',
      turnId: 'turn-terminal',
      sessionId: session.sessionId,
      projectId: project.projectId,
      branchId: 'branch-root',
      role: 'assistant',
      content: 'partial',
      status: 'streaming',
      createdAt: 2,
      updatedAt: 2,
    };
    const terminal: ConversationMessage = {
      ...draft,
      content: 'final answer',
      status: 'complete',
      updatedAt: 3,
    };
    conversationHistoryStore.writeConversationHistory(session.sessionId, [user, draft]);

    conversationHistoryStore.commitConversationTerminal(
      session.sessionId,
      'request-terminal',
      'turn-terminal',
      terminal,
      makeTerminalContextEntry(),
    );

    expect(conversationHistoryStore.readConversationHistory(session.sessionId)).toMatchObject([
      { id: 'user-terminal', content: 'question' },
      { id: 'assistant-terminal', content: 'final answer', status: 'complete' },
    ]);
    expect(sessionContextStore.readSessionContextJournal(session.sessionId)).toMatchObject([
      { turnId: 'turn-terminal' },
    ]);
    expect(fs.existsSync(path.join(session.sessionPath, 'terminal-commit.json'))).toBe(false);
  });
});

describe('session revisions', () => {
  it('numbers every session write in order, broadcasts the written record and pairs reads with the last write', async () => {
    const { projectWorkspaceStore, sessionRecordStore } = await import('./sessionStores');
    const { sessionRevisions } = await import('./SessionRevisionRegistry');
    const projectRoot = path.join(tempRoot, 'revision-root');
    fs.mkdirSync(projectRoot, { recursive: true });
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const seen: Array<import('@shared/types/session').SessionRecordSnapshot> = [];
    const off = sessionRevisions.subscribe((snapshot) => seen.push(snapshot));
    const session = sessionRecordStore.createSession(project.projectId, 'Revisions');
    sessionRecordStore.updateSession(session.sessionId, { agentId: 'debugger' });
    sessionRecordStore.updateSession(session.sessionId, { agentId: 'analyzer' });
    off();

    const own = seen.filter((snapshot) => snapshot.record.sessionId === session.sessionId);
    expect(own.map((snapshot) => snapshot.record.agentId)).toEqual([undefined, 'debugger', 'analyzer']);
    expect(new Set(own.map((snapshot) => snapshot.revision.epoch)).size).toBe(1);
    expect(own[1]!.revision.n).toBeGreaterThan(own[0]!.revision.n);
    expect(own[2]!.revision.n).toBeGreaterThan(own[1]!.revision.n);
    expect(sessionRecordStore.readSessionSnapshot(session.sessionId)).toMatchObject({
      record: { agentId: 'analyzer' },
      revision: own[2]!.revision,
    });
  });
});
