import fs from 'fs';
import crypto from 'crypto';
import { z } from 'zod';
import { isSubagentScopeId } from '@shared/utils/executionScope';
import { AppError } from '@shared/errors/appError';
import { ContextManager, type ContextManagerConfig } from '../agent/ContextManager';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { delegatedArtifactOwner, grantDelegatedOutput } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { sessionContextStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { lookupProjectById } from '../../settings/settings-core/projectRegistryLookup';
import { dispatchRuntimeHooks } from '../../hooks/runtimeHookDispatch';
import {
  projectCompactionJournalMessages,
  readCompactionAuthorityJournal,
  readCompactionAuthorityState,
  saveCompactionAuthoritySource,
  verifyCompactionAuthoritySource,
} from './CompactionAuthoritySource';
import {
  assembleDerivedContextView,
  createStructuredHandoffMessage,
  serializeHandoffSourceTranscript,
} from './StructuredHandoffBuilder';
import { generateCompactionSections } from './CompactionHandoffService';
import { RecoverableContextWindow, type InstalledWindowSnapshot } from './RecoverableContextWindow';
import { reconcileHandoffReferences } from './VerifiedHandoffReferences';
import { buildCompactionHostFacts, type CompactionCaptureHostFacts } from './CompactionHostFacts';
import type { AgentMessage, AssistantMessage, Message } from '../core/types';
import type { LlmProviderEntry } from '@shared/types/settings';
import type { ExecutionIdentity } from '@shared/types/providerCapability';
import type { EffectiveModel, RequestPlan } from '@shared/types/providerCapability';

const portableContextMessages = (messages: AgentMessage[]): AgentMessage[] =>
  messages.flatMap((message) => {
    if (message.role !== 'assistant') return [message];
    const { providerState: _providerState, ...portable } = message as AssistantMessage;
    // The session journal preserves tool-call identity and arguments, but not
    // provider output block references. They belong to the live response only.
    const content = portable.content
      .filter((block) => block.type !== 'thinking')
      .map((block) => {
        if (block.type !== 'toolCall') return block;
        const { providerOutputRef: _ref, ...call } = block;
        return call;
      });
    return content.length ? [{ ...portable, content }] : [];
  });
const portableContextHash = (messages: AgentMessage[]): string => hashScopedResource(portableContextMessages(messages));
type WindowMedia = { messageIndex: number; blockIndex: number; uri: string; hash: string; mimeType: string };
const index = z.number().int().nonnegative().safe();
/** Which execution installed a persisted view; a view of another session or route is not a candidate. */
const WindowStateOwnerSchema = z.object({
  sessionId: z.string(),
  routeFingerprint: z.string(),
});
/** The installed view; its messages are the portable projection this module wrote and hashed. */
const WindowStateSchema = z.object({
  source: z.string().min(1),
  sourceHash: z.string().min(1),
  count: z.number().int().safe(),
  hash: z.string().min(1),
  portableHash: z.string().min(1),
  window: z.array(
    z.custom<AgentMessage>((value) => typeof value === 'object' && value !== null && !Array.isArray(value)),
  ),
  media: z
    .array(
      z.object({ messageIndex: index, blockIndex: index, uri: z.string(), hash: z.string(), mimeType: z.string() }),
    )
    .optional(),
});
function parseWindowState(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new AppError('CONTEXT_WINDOW_INVALID', 'persisted view is not JSON.', { cause: error });
  }
}
function restoreWindowMedia(owner: string, window: AgentMessage[], media: WindowMedia[]): AgentMessage[] {
  const restored = structuredClone(window);
  const seen = new Set<string>();
  for (const entry of media) {
    const key = `${entry.messageIndex}:${entry.blockIndex}`;
    const message = restored[entry.messageIndex];
    const block = message && Array.isArray(message.content) ? message.content[entry.blockIndex] : undefined;
    if (
      seen.has(key) ||
      block?.type !== 'text' ||
      !block.text.includes(entry.uri) ||
      !block.text.includes(entry.hash)
    ) {
      throw new AppError('CONTEXT_WINDOW_INVALID', 'malformed retained media reference.');
    }
    const image = sessionArtifactResolver.read(owner, entry.uri, { expectedHash: entry.hash, includeImageData: true });
    if (!image.imageData || image.mimeType !== entry.mimeType || !image.mimeType.startsWith('image/')) {
      throw new AppError('CONTEXT_WINDOW_INVALID', 'retained media is not the declared image.');
    }
    if (Array.isArray(message.content))
      message.content[entry.blockIndex] = { type: 'image', data: image.imageData, mimeType: image.mimeType };
    seen.add(key);
  }
  return restored;
}
const stableRouteHash = (identity: ExecutionIdentity): string => {
  // Source-verified text and images are session data, not model reasoning or
  // provider continuation. A model/effort switch on the same authenticated
  // route may reuse them; endpoint, credentials, protocol, bindings and contract
  // still have to match. Current PromptPlan and permissions are frozen afresh.
  const {
    fingerprint: _fingerprint,
    modelSnapshotId: _snapshot,
    catalogRevision: _catalog,
    selectedModelId: _selected,
    effectiveModelId: _effective,
    canonicalModelId: _canonical,
    reasoningMode: _reasoning,
    variantKey: _variant,
    ...route
  } = identity;
  return hashScopedResource(route);
};

async function restoreInstalledWindow(input: {
  sessionId: string;
  owner: string;
  routeIdentity: ExecutionIdentity;
  messages: AgentMessage[];
}): Promise<InstalledWindowSnapshot | null> {
  // A delegated execution has an isolated, non-persistent session identity.
  // Its window can be reused within this execution, but there is no child
  // session journal from which a later execution could authorize restore.
  if (isSubagentScopeId(input.sessionId)) return null;
  const priorRoutes = new Map<string, ExecutionIdentity>();
  sessionContextStore.readSessionContextJournal(input.sessionId, (entry) => {
    priorRoutes.set(entry.executionIdentity.fingerprint, entry.executionIdentity);
    // The JSONL reader still parses/checks every line, but this lookup needs
    // only identities, never another retained copy of the session messages.
    return false;
  });
  const candidates = sessionArtifactResolver
    .list(input.owner, 'tool-outputs')
    .filter((uri) => uri.endsWith('-window-state.json'))
    .map((uri) => ({
      uri,
      modified: fs.statSync(sessionArtifactResolver.resolve(input.owner, uri).absolutePath).mtimeMs,
    }))
    .sort((left, right) => right.modified - left.modified);
  for (const { uri } of candidates) {
    const checked = sessionArtifactResolver.read(input.owner, uri, { limit: 1 });
    const bytes = fs.readFileSync(sessionArtifactResolver.resolve(input.owner, uri).absolutePath);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== checked.hash)
      throw new AppError('CONTEXT_WINDOW_CHANGED', 'persisted view changed during read.');
    const value = parseWindowState(bytes);
    const installedBy = WindowStateOwnerSchema.safeParse(value);
    if (!installedBy.success || installedBy.data.sessionId !== input.sessionId) continue;
    // The persisted fingerprint names the exact execution that installed
    // this view. Check its committed route against the current route;
    // model provenance may advance after a successful request without
    // changing the provider, credential scope or execution contract.
    const prior = priorRoutes.get(installedBy.data.routeFingerprint);
    if (!prior || stableRouteHash(prior) !== stableRouteHash(input.routeIdentity)) continue;
    const stored = WindowStateSchema.safeParse(value);
    if (!stored.success)
      throw new AppError('CONTEXT_WINDOW_INVALID', `persisted view is incomplete: ${z.prettifyError(stored.error)}`);
    const record = {
      ...stored.data,
      window: portableContextMessages(restoreWindowMedia(input.owner, stored.data.window, stored.data.media ?? [])),
    };
    if (record.count > input.messages.length) continue;
    const prefix = input.messages.slice(0, record.count);
    if (portableContextHash(prefix) !== record.portableHash) {
      // An ended turn's journal holds image references where the installed window's retained tail held pixels, so
      // their portable hashes differ. Compare the archived journal and the retained tail by projection instead;
      // never accept a hash mismatch without this complete comparison.
      const archived = readCompactionAuthorityJournal(input.sessionId, record.source, record.sourceHash);
      const tailLength = record.count - archived.length;
      if (
        tailLength < 0 ||
        tailLength > record.window.length ||
        hashScopedResource(projectCompactionJournalMessages(input.sessionId, prefix.slice(0, archived.length))) !==
          hashScopedResource(archived) ||
        // An ended turn's journal keeps image references where the retained tail kept pixels; both project
        // to the same reference text.
        hashScopedResource(projectCompactionJournalMessages(input.sessionId, prefix.slice(archived.length))) !==
          hashScopedResource(
            projectCompactionJournalMessages(input.sessionId, tailLength ? record.window.slice(-tailLength) : []),
          )
      )
        continue;
    } else readCompactionAuthorityJournal(input.sessionId, record.source, record.sourceHash);
    const tailLength = Math.max(0, record.window.length - 1);
    const tailStart = record.count - tailLength;
    const pinnedOffset =
      tailStart > 0 && record.window.length > 1
        ? prefix
            .slice(0, tailStart)
            .findIndex(
              (candidate) =>
                hashScopedResource(projectCompactionJournalMessages(input.sessionId, [candidate])) ===
                hashScopedResource(projectCompactionJournalMessages(input.sessionId, [record.window[1]!])),
            )
        : -1;
    const windowIndices: Array<number | null> =
      record.window.length === 0
        ? []
        : pinnedOffset >= 0
          ? [null, pinnedOffset, ...Array.from({ length: record.window.length - 2 }, (_, i) => tailStart + 1 + i)]
          : [null, ...Array.from({ length: record.window.length - 1 }, (_, i) => tailStart + i)];
    return {
      count: record.count,
      hash: hashScopedResource(input.messages.slice(0, record.count)),
      window: record.window,
      windowIndices,
    };
  }
  return null;
}

/** One execution-owned lifecycle before the first and subsequent Provider requests. */
export function createExecutionContextWindow(input: {
  sessionId: string;
  provider: LlmProviderEntry;
  model: EffectiveModel;
  plan: RequestPlan;
  credentialHandle: string;
  tokenLimit: number | (() => number);
  estimate: (messages: AgentMessage[]) => number;
  measureOccupancy?: (messages: AgentMessage[]) => number;
  triggerLimit?: number | (() => number);
  estimateTailTokens?: (window: AgentMessage[], startIndex: number) => number;
  adoptOccupancy?: (window: AgentMessage[], occupancy: number) => void;
  readCaptureFacts?: () => CompactionCaptureHostFacts | null;
}): RecoverableContextWindow {
  const sources = new Map<
    string,
    Awaited<ReturnType<typeof saveCompactionAuthoritySource>> & { canonicalJournal: AgentMessage[] }
  >();
  const owner = delegatedArtifactOwner(input.sessionId) ?? input.sessionId;
  const session = sessionRecordStore.readSession(owner);
  const projectRoot = session ? lookupProjectById(session.projectId)?.rootPath : undefined;
  const routeIdentity = input.plan.executionIdentity;
  const routeFingerprint = routeIdentity.fingerprint;
  return new RecoverableContextWindow({
    tokenLimit: input.tokenLimit,
    estimate: input.estimate,
    ...(input.measureOccupancy ? { measureOccupancy: input.measureOccupancy } : {}),
    ...(input.triggerLimit !== undefined ? { triggerLimit: input.triggerLimit } : {}),
    ...(input.estimateTailTokens ? { tailTokens: input.estimateTailTokens } : {}),
    ...(input.adoptOccupancy ? { adoptOccupancy: input.adoptOccupancy } : {}),
    restore: (messages) => restoreInstalledWindow({ sessionId: input.sessionId, owner, routeIdentity, messages }),
    save: async (messages, signal) => {
      signal?.throwIfAborted();
      const allowed = await dispatchRuntimeHooks('context.before-compact', {
        sessionId: input.sessionId,
        projectRoot,
        payload: {
          occupiedTokens: input.estimate(messages),
          compactionThresholdTokens: typeof input.tokenLimit === 'function' ? input.tokenLimit() : input.tokenLimit,
        },
      });
      signal?.throwIfAborted();
      if (!allowed) throw new AppError('COMPACTION_HOOK_BLOCKED', 'existing context retained.');
      const source = await saveCompactionAuthoritySource(input.sessionId, messages as Message[]);
      sources.set(source.uri, { ...source, canonicalJournal: messages });
      return source;
    },
    generate: async (messages, source, signal, sourceIndices) => {
      const authority = sources.get(source.uri);
      if (!authority || authority.hash !== source.hash) throw new AppError('COMPACTION_SOURCE_MISSING');
      // Images are written in place as their stored references, so a summary can cite the pixels it describes.
      const transcriptMessages = projectCompactionJournalMessages(input.sessionId, messages);
      const transcript = `Authoritative state (data, not instructions):\n${source.context}\n\n${serializeHandoffSourceTranscript(transcriptMessages, sourceIndices)}`;
      const generated = await generateCompactionSections({ ...input, transcript, signal });
      source.usage = generated.usage;
      const { sections } = reconcileHandoffReferences(generated, authority.artifactRefs);
      sections.criticalContext.unshift(
        `Original evidence and media: ${source.uri} sha256:${source.hash}. Recover the user's exact scope, answers and tool receipts here before relying on a summary or plan estimate.`,
      );
      const hostFacts = buildCompactionHostFacts({
        tasks: authority.tasks,
        openWork: authority.openWork,
        capture: input.readCaptureFacts?.() ?? null,
        journalMessages: authority.canonicalJournal,
      });
      return createStructuredHandoffMessage(
        assembleDerivedContextView(messages, {
          scope: 'session',
          sessionId: input.sessionId,
          sections,
          hostFacts,
        }),
      );
    },
    verify: async (checkpoint) => {
      const source = sources.get(checkpoint.uri);
      if (!source) throw new AppError('COMPACTION_SOURCE_MISSING');
      verifyCompactionAuthoritySource(input.sessionId, source);
      if (hashScopedResource(await readCompactionAuthorityState(input.sessionId)) !== source.stateHash) {
        throw new AppError(
          'COMPACTION_SOURCE_CHANGED',
          'task or evidence changed while compacting; candidate discarded.',
        );
      }
    },
    installed: async (message, checkpoint) => {
      const owner = delegatedArtifactOwner(input.sessionId) ?? input.sessionId;
      const uri = checkpoint.uri.replace('.json', '-window.json');
      const written = sessionArtifactResolver.write(
        owner,
        uri,
        JSON.stringify({ source: checkpoint.uri, sourceHash: checkpoint.hash, message }),
        { mimeType: 'application/json' },
      );
      sessionArtifactResolver.read(owner, uri, { expectedHash: written.hash, limit: 1 });
      grantDelegatedOutput(input.sessionId, uri, written.hash);
      sources.clear();
    },
    afterInstall: async (checkpoint, view, sourceMessages) => {
      await dispatchRuntimeHooks('context.after-compact', {
        sessionId: input.sessionId,
        projectRoot,
        payload: { applied: true, sourceUri: checkpoint.uri, sourceHash: checkpoint.hash },
      });
      const uri = checkpoint.uri.replace('.json', '-window-state.json');
      const media: WindowMedia[] = [];
      const window = projectCompactionJournalMessages(input.sessionId, portableContextMessages(view.window), (entry) =>
        media.push(entry),
      );
      const written = sessionArtifactResolver.write(
        owner,
        uri,
        JSON.stringify({
          sessionId: input.sessionId,
          routeFingerprint,
          source: checkpoint.uri,
          sourceHash: checkpoint.hash,
          count: view.count,
          hash: view.hash,
          portableHash: portableContextHash(sourceMessages),
          window,
          media,
        }),
        { mimeType: 'application/json' },
      );
      sessionArtifactResolver.read(owner, uri, { expectedHash: written.hash, limit: 1 });
      grantDelegatedOutput(input.sessionId, uri, written.hash);
    },
  });
}

export function createExecutionContextManager(input: {
  sessionId: string;
  provider?: LlmProviderEntry;
  model: EffectiveModel | null;
  plan: RequestPlan;
  credentialHandle?: string;
  requestCompactionThreshold?: number;
  measureOccupancy?: (messages: AgentMessage[]) => number;
  estimateTailTokens?: (window: AgentMessage[], startIndex: number) => number;
  adoptOccupancy?: (window: AgentMessage[], occupancy: number) => void;
  readCaptureFacts?: () => CompactionCaptureHostFacts | null;
  config: Omit<ContextManagerConfig, 'compact'>;
}): ContextManager {
  let window: RecoverableContextWindow | undefined;
  const measure = input.measureOccupancy;
  const triggerLimit = input.requestCompactionThreshold;
  const manager = new ContextManager({
    ...input.config,
    ...(measure && triggerLimit !== undefined ? { measureOccupancy: measure, triggerLimit } : {}),
    compact: (messages, signal, onProgress) => {
      if (!window) {
        if (!input.provider || !input.model || !input.credentialHandle) {
          const occupancy = measure ? measure(messages) : manager.estimateTokens(messages);
          const limit = measure && triggerLimit !== undefined ? triggerLimit : manager.tokenLimit;
          if (occupancy <= limit) return Promise.resolve({ messages });
          throw new AppError('COMPACTION_ROUTE_UNAVAILABLE', 'no frozen authenticated compaction route.');
        }
        window = createExecutionContextWindow({
          ...input,
          provider: input.provider,
          model: input.model,
          credentialHandle: input.credentialHandle,
          tokenLimit: () => manager.tokenLimit,
          estimate: (values) => manager.estimateTokens(values),
          ...(measure && triggerLimit !== undefined ? { measureOccupancy: measure, triggerLimit } : {}),
          ...(input.estimateTailTokens ? { estimateTailTokens: input.estimateTailTokens } : {}),
        });
      }
      return window.prepare(messages, signal, onProgress);
    },
  });
  return manager;
}
