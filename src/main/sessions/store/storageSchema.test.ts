import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { afterEach } from 'vitest';
import { readPersistedRun } from '../run/sessionRunPersistence';
import { createDefaultSettingsFile } from '../../settings/settings-core/settingsDefaults';
import { parseSettingsFile } from '../../settings/settings-core/settingsFileSchema';
import { parseJsonWith, readValidatedSync } from '../../runtime/atomicFile';
import { stringifyYaml } from '../../runtime/yaml';
import { ProjectRegistrySchema } from '../../runtime/projectRegistrySchema';
import { StorageIo } from '../../runtime/StorageIo';
import { SessionContextStore } from './SessionContextStore';
import {
  SessionRecordSchema,
  SessionAttachmentManifestSchema,
  toSessionAttachmentManifest,
  SessionShellStateSchema,
  toSessionShellStateManifest,
  ConversationTurnCommitSchema,
  ConversationTerminalAppendSchema,
} from './storageSchema';

describe('session usage ledger', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function ledgerStore() {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-usage-ledger-'));
    roots.push(sessionPath);
    const store = new SessionContextStore({
      io: new StorageIo(),
      sessions: { findSessionLocation: () => ({ sessionPath }) },
    });
    return { store, ledgerPath: path.join(sessionPath, 'usage-ledger.jsonl') };
  }

  const line = {
    at: 1,
    scope: 'turn' as const,
    runId: 'run_1',
    turnId: 'turn_1',
    scopeId: 'sess_1',
    agentId: 'general',
    providerId: 'provider',
    modelId: 'model',
    inputTokens: 10,
    outputTokens: 2,
    promptBudgetTokens: 100,
    breakdown: [{ id: 'conversation' as const, tokens: 10, count: 1 }],
    tools: ['shell'],
    request: { turnKey: 'turn-1', requestId: 'llm-call-1' },
  };

  it('reads back the calls it appended, oldest first', () => {
    const { store } = ledgerStore();
    store.appendUsageLedger('sess_1', line);
    store.appendUsageLedger('sess_1', {
      ...line,
      at: 2,
      scope: 'compaction',
      breakdown: null,
      tools: [],
      request: null,
    });
    expect(store.readUsageLedger('sess_1').map((entry) => entry.scope)).toEqual(['turn', 'compaction']);
  });

  it('fails the read on a line in another format and names the file, leaving its bytes in place', () => {
    const { store, ledgerPath } = ledgerStore();
    store.appendUsageLedger('sess_1', line);
    fs.appendFileSync(ledgerPath, `${JSON.stringify({ schemaVersion: '1', ...line })}\n`);
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    expect(() => store.readUsageLedger('sess_1')).toThrow(/STORAGE_CORRUPT.*usage-ledger\.jsonl/);
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(raw);
  });
});

describe('session shell-state schema', () => {
  it('accepts a current { state } document', () => {
    expect(SessionShellStateSchema.parse(toSessionShellStateManifest({ cwd: 'D:/Projects/app' }))).toEqual({
      state: { cwd: 'D:/Projects/app' },
    });
  });

  it('reports a structurally invalid on-disk document and keeps a copy', () => {
    const io = new StorageIo();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-shell-state-'));
    const filePath = path.join(root, 'shell-state.json');
    fs.writeFileSync(filePath, JSON.stringify({ state: { cwd: 12 } }), 'utf8');
    expect(() => io.readJson(filePath, SessionShellStateSchema)).toThrow(/STORAGE_CORRUPT|STORAGE_SCHEMA/);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(
      fs.readdirSync(path.dirname(filePath)).some((name) => name.startsWith(`${path.basename(filePath)}.corrupt-`)),
    ).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('StorageIo schema-backed readJson', () => {
  const roots: string[] = [];
  const io = new StorageIo();

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function tempRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-storage-schema-'));
    roots.push(root);
    return root;
  }

  it('returns a valid session record', () => {
    const root = tempRoot();
    const filePath = path.join(root, 'session.json');
    const record = {
      sessionId: 'sess_1',
      projectId: 'proj_1',
      title: 't',
      goal: '',
      sessionPath: filePath,
      createdAt: 1,
      updatedAt: 1,
    };
    io.writeJsonAtomic(filePath, record);
    expect(io.readJson(filePath, SessionRecordSchema)).toMatchObject({ sessionId: 'sess_1' });
  });

  it('reports structurally invalid JSON under a schema and keeps a copy', () => {
    const root = tempRoot();
    const filePath = path.join(root, 'session.json');
    fs.writeFileSync(filePath, JSON.stringify({ sessionId: 1 }), 'utf8');
    expect(() => io.readJson(filePath, SessionRecordSchema)).toThrow(/STORAGE_CORRUPT/);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(
      fs.readdirSync(path.dirname(filePath)).some((name) => name.startsWith(`${path.basename(filePath)}.corrupt-`)),
    ).toBe(true);
  });
});

const legalSession = {
  sessionId: 'sess_1',
  projectId: 'proj_1',
  title: 't',
  goal: '',
  sessionPath: 'D:/sess',
  createdAt: 1,
  updatedAt: 1,
};

const legalAttachment = {
  attachmentId: 'att_1',
  sessionId: 'sess_1',
  projectId: 'proj_1',
  kind: 'file' as const,
  fileName: 'note.txt',
  filePath: 'D:/note.txt',
  mimeType: 'text/plain',
  size: 4,
  createdAt: 1,
};

const legalRun = {
  kind: 'mission' as const,
  mission: 'debugger' as const,
  profileId: 'debugger',
  runId: 'run_1',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  caseId: 'sess_1',
  goal: 'g',
  captures: [],
  startedAt: 1,
  status: 'running' as const,
  backend: 'local' as const,
  createdAt: 1,
  updatedAt: 1,
  runtime: {
    backend: 'local' as const,
    entry_mode: 'cli' as const,
    context_id: null,
    runtime_owner: null,
    session_id: 'sess_1',
  },
};

const legalTurnCommit = {
  requestId: 'req_1',
  turnId: 'turn_1',
  phase: 'prepared' as const,
  beforeHistory: [],
  beforeBranch: null,
  beforeAttachments: [],
  afterAttachments: [],
  importedPaths: [],
};

const appendFile = { existed: true, bytes: 0, sha256: 'a'.repeat(64), append: '' };
const legalTerminalCommit = {
  requestId: 'req_1',
  turnId: 'turn_1',
  phase: 'prepared' as const,
  history: appendFile,
  context: appendFile,
};

const legalRegistry = {
  projects: [
    {
      projectId: 'p1',
      name: 'Demo',
      rootPath: 'D:/demo',
      slug: 'demo',
      resourcePath: 'D:/demo/.rdc-agent',
      knowledgePath: 'D:/demo/.rdc-agent/knowledge',
      inputsPath: 'D:/demo/.rdc-agent/inputs',
      inputs: [],
      inputsUpdatedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
};

describe('external capture registry boundary', () => {
  const external = {
    inputId: 'reference_test',
    fileName: 'original.rdc',
    filePath: 'D:/source/original.rdc',
    source: 'external_reference',
    discoveredAt: 1,
    lastModifiedAt: 1,
    size: 8,
    contentSha256: 'a'.repeat(64),
    referenceIdentity: { device: '1', inode: '2', birthtimeNs: '3' },
  };
  const registry = (input: Record<string, unknown>) => ({
    ...legalRegistry,
    projects: legalRegistry.projects.map((project) => ({ ...project, inputs: [input] })),
  });
  it('keeps existing registries readable and round-trips the new exact reference fields', () => {
    expect(ProjectRegistrySchema.parse(legalRegistry)).toEqual(legalRegistry);
    expect(ProjectRegistrySchema.parse(registry(external))).toMatchObject(registry(external));
  });
  it.each(['contentSha256', 'referenceIdentity'])('rejects external references missing %s', (field) => {
    expect(ProjectRegistrySchema.safeParse(registry({ ...external, [field]: undefined })).success).toBe(false);
  });
});

describe('storage schema store quartet', () => {
  const roots: string[] = [];
  const io = new StorageIo();

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function tempRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-store-quartet-'));
    roots.push(root);
    return root;
  }

  const stores = [
    {
      name: 'projects registry',
      file: 'registry.json',
      legal: legalRegistry,
      corrupt: { projects: 'nope' },
      read: (filePath: string) => io.readJson(filePath, ProjectRegistrySchema),
    },
    {
      name: 'session record',
      file: 'session.json',
      legal: legalSession,
      corrupt: { sessionId: 1 },
      read: (filePath: string) => io.readJson(filePath, SessionRecordSchema),
    },
    {
      name: 'attachments',
      file: 'attachments.json',
      legal: toSessionAttachmentManifest([legalAttachment]),
      corrupt: [{ attachmentId: 1 }],
      read: (filePath: string) => io.readJson(filePath, SessionAttachmentManifestSchema),
    },
    {
      name: 'turn-commit',
      file: 'conversation-turn-commit.json',
      legal: legalTurnCommit,
      corrupt: { requestId: 1 },
      read: (filePath: string) => io.readJson(filePath, ConversationTurnCommitSchema),
    },
    {
      name: 'terminal-commit',
      file: 'conversation-terminal-commit.json',
      legal: legalTerminalCommit,
      corrupt: { requestId: 1 },
      read: (filePath: string) => io.readJson(filePath, ConversationTerminalAppendSchema),
    },
    {
      name: 'run',
      file: 'run.json',
      legal: legalRun,
      corrupt: { runId: 1 },
      read: (filePath: string) => readPersistedRun(io, path.dirname(filePath), 'sess_1', 'run_1'),
    },
    {
      name: 'settings',
      file: 'config.json',
      legal: createDefaultSettingsFile(),
      corrupt: { ...createDefaultSettingsFile(), appearance: 12 },
      read: (filePath: string) => readValidatedSync(filePath, parseJsonWith(parseSettingsFile)),
    },
  ] as const;

  it('covers every required store', () => {
    expect(stores.map((store) => store.name)).toEqual([
      'projects registry',
      'session record',
      'attachments',
      'turn-commit',
      'terminal-commit',
      'run',
      'settings',
    ]);
  });

  for (const store of stores) {
    describe(store.name, () => {
      it('accepts a legal current document', () => {
        const filePath = path.join(tempRoot(), store.file);
        io.writeJsonAtomic(filePath, store.legal);
        const parsed = store.read(filePath);
        expect(parsed).toBeTruthy();
        if (store.name === 'attachments') expect(Array.isArray(parsed)).toBe(true);
      });

      it('fail-closes a structurally damaged document', () => {
        const filePath = path.join(tempRoot(), store.file);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(store.corrupt), 'utf8');
        expect(() => store.read(filePath)).toThrow(/STORAGE_CORRUPT|STORAGE_SCHEMA/);
      });

      it('refuses a document that still carries a format version, leaving its bytes in place', () => {
        const filePath = path.join(tempRoot(), store.file);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const raw = JSON.stringify({ schemaVersion: '1', ...store.legal });
        fs.writeFileSync(filePath, raw, 'utf8');
        expect(() => store.read(filePath)).toThrow(/STORAGE_CORRUPT|STORAGE_SCHEMA/);
        expect(fs.readFileSync(filePath, 'utf8')).toBe(raw);
      });
    });
  }

  it('rejects a YAML-only Run even when its projection claims the current schema', () => {
    const root = tempRoot();
    const runPath = path.join(root, 'run');
    fs.mkdirSync(runPath, { recursive: true });
    const yamlPath = path.join(runPath, 'run.yaml');
    const original = stringifyYaml({ schema_version: '3', run_id: 'run_1' });
    fs.writeFileSync(yamlPath, original, 'utf8');
    expect(() => readPersistedRun(io, runPath, 'sess_1', 'run_1')).toThrow(/STORAGE_SCHEMA/);
    expect(fs.readFileSync(yamlPath, 'utf8')).toBe(original);
  });
});
