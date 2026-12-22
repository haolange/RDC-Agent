import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { AppError } from '@shared/errors/appError';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { formatSurfaceLink, parseSurfaceLink } from '@shared/types/surface';
import { rdcExecutionReceipts, type RdcExecutionReceipts } from '../../rdc/RdcExecutionReceipts';
import { delegatedArtifactOwner } from '../../sessions/artifacts/DelegatedArtifactAccess';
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
  receipts: RdcExecutionReceipts;
}

const DEFAULT_DEPS: ChatSurfaceDeps = {
  service: investigationArtifactService,
  resolver: sessionArtifactResolver,
  receipts: rdcExecutionReceipts,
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

async function closureOf(deps: ChatSurfaceDeps, sessionId: string): Promise<BindingClosure> {
  const snapshot = await deps.service.snapshot(sessionId);
  return sessionClosure(
    sessionId,
    {
      resolver: deps.resolver,
      receipts: deps.receipts,
      currentEvidence: () => snapshot.currentEvidence(),
    },
    snapshot.lookup(),
  );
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
  if (typeof pinned.toolOutput === 'string' && pinned.expectedHash === undefined) {
    const hash = await hashOf(pinned.toolOutput);
    if (hash) pinned.expectedHash = `sha256:${hash}`;
  }
  return pinned;
}

async function toolOutputHash(deps: ChatSurfaceDeps, sessionId: string, uri: string): Promise<string | null> {
  try {
    if (parseSessionArtifactUri(uri).category !== 'tool-outputs') return null;
    return (await deps.resolver.load(sessionId, uri)).fileHash;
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
  if (delegatedArtifactOwner(sessionId))
    throw new AppError('INVESTIGATION_SESSION_DENIED', 'a chat surface belongs to the conversation’s own answer');
  const parsed = CHAT_SURFACE.safeParse(input);
  if (!parsed.success) throw new ChatSurfaceRejected(issueLines(parsed.error.issues));
  const spec: SurfaceSpec = CHAT_SURFACE.parse(
    await pinToolOutputs(parsed.data, (uri) => toolOutputHash(deps, sessionId, uri)),
  );
  const { failures, echo } = resolveSurface('chat', spec, { closure: await closureOf(deps, sessionId), report: null });
  if (failures.length) throw new ChatSurfaceRejected(failures);
  const bytes = Buffer.from(JSON.stringify(spec), 'utf8');
  const hash = sha256(bytes);
  const name = hash.slice(0, 16);
  deps.resolver.write(sessionId, formatSessionArtifactUri('surfaces', `${name}.json`), bytes, {
    mimeType: 'application/json',
  });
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
