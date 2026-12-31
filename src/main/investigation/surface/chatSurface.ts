import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { AppError } from '@shared/errors/appError';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { formatSurfaceLink, parseSurfaceLink } from '@shared/types/surface';
import { isSubagentScopeId } from '@shared/utils/executionScope';
import { gpuExecutionReceipts, type GpuExecutionReceipts } from '../../gpu-tool/GpuExecutionReceipts';
import {
  grantDelegatedOutput,
  delegatedArtifactOwner,
  delegatedArtifactReferences,
} from '../../sessions/artifacts/DelegatedArtifactAccess';
import {
  sessionArtifactResolver,
  type SessionArtifactResolver,
} from '../../sessions/artifacts/SessionArtifactResolver';
import {
  formatSessionArtifactUri,
  parseSessionArtifactUri,
  SessionArtifactError,
} from '../../sessions/artifacts/sessionArtifactContract';
import { investigationArtifactService, type InvestigationArtifactService } from '../InvestigationArtifactService';
import { sessionClosure, type BindingClosure } from './bindingClosure';
import { resolveSurface, type SurfaceResolution } from './resolveSurface';
import { surfaceSchema } from './surfaceSpecSchema';
import type { SurfaceSpec } from '@shared/types/surfaceSpec';
import type { ChatSurfaceReadResult } from '@shared/types/investigationVisualReport';

export interface ChatSurfaceDeps {
  service: InvestigationArtifactService;
  resolver: SessionArtifactResolver;
  receipts: GpuExecutionReceipts;
}

const DEFAULT_DEPS: ChatSurfaceDeps = {
  service: investigationArtifactService,
  resolver: sessionArtifactResolver,
  receipts: gpuExecutionReceipts,
};

const CHAT_SURFACE = surfaceSchema('chat');

/** A chat surface that cannot be written: its spec or bindings, every problem listed at once. */
export class ChatSurfaceRejected extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join('\n'));
    this.name = 'ChatSurfaceRejected';
  }
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function closureOf(
  deps: ChatSurfaceDeps,
  sessionId: string,
  grant?: ReadonlyMap<string, string>,
): Promise<BindingClosure> {
  const snapshot = await deps.service.snapshot(sessionId);
  const all = sessionClosure(
    sessionId,
    {
      resolver: deps.resolver,
      receipts: deps.receipts,
      currentEvidence: () => snapshot.currentEvidence(),
    },
    snapshot.lookup(),
  );
  if (!grant) return all;
  const permits = (kind: 'evidence' | 'experiment' | 'world_state' | 'claim', id: string) => {
    const entry = snapshot.currentRecordVersion(kind, id);
    return Boolean(entry && grant.get(entry.contentUri) === bareInvestigationHash(entry.contentHash));
  };
  return {
    ...all,
    owner: 'the delegation',
    claim: (id) => (permits('claim', id) ? all.claim(id) : null),
    evidence: (id) => (permits('evidence', id) ? all.evidence(id) : null),
    experiment: (id) => (permits('experiment', id) ? all.experiment(id) : null),
    worldState: (id) => (permits('world_state', id) ? all.worldState(id) : null),
    imageHash: (uri) => (grant.has(uri) && grant.get(uri) === all.imageHash(uri) ? grant.get(uri) : undefined),
  };
}

/** Each Zod issue as its path and message; a union reports the branch that came closest. */
function issueLines(issues: ZodError['issues'], prefix: readonly PropertyKey[] = []): string[] {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors.length)
      return issueLines(
        issue.errors.reduce((best, branch) => (branch.length < best.length ? branch : best)),
        path,
      );
    return [`${path.length ? path.map(String).join('/') : 'surface'}: ${issue.message}`];
  });
}

/** The session's own tool results a spec points into, each pinned to the bytes it has now. */
async function pinToolOutputs(value: unknown, hashOf: (uri: string) => Promise<string | null>): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((item) => pinToolOutputs(item, hashOf)));
  if (!value || typeof value !== 'object') return value;
  const pinned: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) pinned[key] = await pinToolOutputs(item, hashOf);
  if (typeof pinned.toolOutput === 'string') {
    const hash = await hashOf(pinned.toolOutput);
    if (hash && pinned.expectedHash === undefined) pinned.expectedHash = `sha256:${hash}`;
  }
  return pinned;
}

async function toolOutputHash(
  deps: ChatSurfaceDeps,
  sessionId: string,
  uri: string,
  expectedHash?: string,
): Promise<string | null> {
  try {
    if (parseSessionArtifactUri(uri).category !== 'tool-outputs') return null;
    return (await deps.resolver.load(sessionId, uri, { expectedHash })).fileHash;
  } catch {
    // A URI that does not read stays unpinned; the component that binds it names the failure.
    return null;
  }
}

/**
 * A chat surface checked and stored for the answer to show: the spec against the chat catalog, then every binding
 * against the session's current records and tool results, all problems reported at once. Tool results are pinned to
 * their bytes, and the stored spec is content-addressed, so the link names exactly what was checked.
 */
export async function writeChatSurface(
  sessionId: string,
  input: unknown,
  deps: ChatSurfaceDeps = DEFAULT_DEPS,
): Promise<{ link: string; echo: SurfaceResolution['echo'] }> {
  const owner = delegatedArtifactOwner(sessionId);
  if (!owner && isSubagentScopeId(sessionId)) throw new AppError('INVESTIGATION_SESSION_DENIED');
  const target = owner ?? sessionId;
  const refs = delegatedArtifactReferences(sessionId);
  const grant = refs ? new Map(refs.map((r) => [r.uri, bareInvestigationHash(r.hash)])) : undefined;
  const parsed = CHAT_SURFACE.safeParse(input);
  if (!parsed.success) throw new ChatSurfaceRejected(issueLines(parsed.error.issues));
  const spec: SurfaceSpec = CHAT_SURFACE.parse(
    await pinToolOutputs(parsed.data, async (uri) => {
      if (grant && !grant.has(uri)) throw new ChatSurfaceRejected(['tool result is outside this delegation']);
      const hash = await toolOutputHash(deps, target, uri, grant?.get(uri));
      if (grant && !hash) throw new ChatSurfaceRejected(['tool result no longer matches the delegation']);
      return hash;
    }),
  );
  const { failures, echo } = resolveSurface('chat', spec, {
    closure: await closureOf(deps, target, grant),
    report: null,
  });
  if (failures.length) throw new ChatSurfaceRejected(failures);
  const bytes = Buffer.from(JSON.stringify(spec), 'utf8');
  const hash = sha256(bytes);
  const name = hash.slice(0, 16);
  if (owner && delegatedArtifactOwner(sessionId) !== owner) throw new AppError('INVESTIGATION_SESSION_DENIED');
  const uri = formatSessionArtifactUri('surfaces', `${name}.json`);
  deps.resolver.write(target, uri, bytes, {
    mimeType: 'application/json',
  });
  if (owner) grantDelegatedOutput(sessionId, uri, hash);
  return { link: formatSurfaceLink(name, `sha256:${hash}`), echo };
}

/**
 * A chat surface as the answer shows it, resolved again on every read: bytes that changed since the answer named
 * them do not read, and a component whose record or tool result no longer binds stands unreadable on its own.
 */
export async function readChatSurface(
  sessionId: string,
  link: string,
  deps: ChatSurfaceDeps = DEFAULT_DEPS,
): Promise<ChatSurfaceReadResult> {
  const target = parseSurfaceLink(link);
  if (!target)
    return { ok: false, status: 'error', errorCode: 'ARTIFACT_URI_INVALID', error: `${link} is not a surface` };
  const uri = formatSessionArtifactUri('surfaces', `${target.name}.json`);
  let bytes: Buffer;
  try {
    const expectedHash = bareInvestigationHash(target.contentHash);
    bytes = (await deps.resolver.load(sessionId, uri, { expectedHash })).bytes;
  } catch (error) {
    if (!(error instanceof SessionArtifactError) || error.code !== 'ARTIFACT_HASH_MISMATCH') throw error;
    return {
      ok: false,
      status: 'hash-mismatch',
      errorCode: 'ARTIFACT_HASH_MISMATCH',
      error: `${uri} no longer has the bytes the answer names`,
    };
  }
  const spec = CHAT_SURFACE.parse(JSON.parse(bytes.toString('utf8')));
  const { view } = resolveSurface('chat', spec, { closure: await closureOf(deps, sessionId), report: null });
  return { ok: true, surface: view };
}
