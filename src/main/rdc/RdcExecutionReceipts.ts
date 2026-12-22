import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z, type ZodType } from 'zod';
import { AppError } from '@shared/errors/appError';
import {
  sessionArtifactResolver,
  type SessionArtifactLoad,
  type SessionArtifactResolver,
} from '../sessions/artifacts/SessionArtifactResolver';
import { secretStorageService } from '../settings/settings-core/SecretStorageService';
import { rdcDigest } from './RdcOperationCatalog';
import { RdcProcessIdentitySchema } from './RdcProcessIdentity';
import { replayIncarnation, type RdcLeaseIdentity } from './RdcTurnBindings';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { RdcValidatedEvidence } from './RdcValidatedEvidence';
import type { RdcProcessIdentity } from './RdcProcessIdentity';

export interface RdcExecutionReceipt {
  sessionId: string;
  projectId: string;
  turnId: string;
  toolCallId: string;
  experimentId: string;
  contextId: string;
  leaseVersion: number;
  replaySessionId: string;
  operation: string;
  definitionsFingerprint: string;
  processIdentity: RdcProcessIdentity;
  evidence: RdcValidatedEvidence;
  argsFingerprint: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  resultHash: string;
  startedAt: number;
  completedAt: number;
  exitCode: 0;
}
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const RdcExecutionReceiptSchema: ZodType<RdcExecutionReceipt> = z
  .object({
    sessionId: z.string(),
    projectId: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    experimentId: z.string(),
    contextId: z.string(),
    leaseVersion: z.number(),
    replaySessionId: z.string(),
    operation: z.string(),
    definitionsFingerprint: sha256Hex,
    processIdentity: RdcProcessIdentitySchema,
    evidence: z.union([
      z.object({
        kind: z.literal('measurement'),
        method: z.enum(['event_durations', 'counters', 'image', 'frame_timing']),
        conditionsFingerprint: z.string(),
        values: z.unknown(),
      }),
      z.object({ kind: z.enum(['intervention', 'rollback']), replacementId: z.string() }),
    ]),
    argsFingerprint: z.string(),
    args: z.record(z.string(), z.unknown()),
    result: z.record(z.string(), z.unknown()),
    resultHash: z.string(),
    startedAt: z.number(),
    completedAt: z.number(),
    exitCode: z.literal(0),
  })
  .strict();
const SignedReceiptSchema = z.object({ body: z.string(), signature: sha256Hex });

export type ReceiptListing =
  { receipt: RdcExecutionReceipt; ref: InvestigationContentRef } | { uri: string; error: unknown };

type ReceiptInvalidCode = 'RDC_RECEIPT_INVALID' | 'RDC_LIFECYCLE_RECEIPT_INVALID';

/** The JSON body of a receipt this process signed with `key`; anything unsigned or forged is rejected with `code`. */
export function openSignedRdcReceipt(text: string, key: () => string, code: ReceiptInvalidCode): unknown {
  const signed = SignedReceiptSchema.safeParse(parseReceiptJson(text, code));
  if (!signed.success) throw new AppError(code, 'unsigned content.');
  const expected = createHmac('sha256', key()).update(signed.data.body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signed.data.signature, 'hex')))
    throw new AppError(code, 'signature mismatch.');
  return parseReceiptJson(signed.data.body, code);
}

function parseReceiptJson(text: string, code: ReceiptInvalidCode): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new AppError(code, 'receipt is not JSON.', { cause: error });
  }
}

const KEY_REF = 'rdc-execution-receipt-signing';
/** Where signed receipts live in a session's tool outputs. */
export const RECEIPT_URI_PREFIX = 'session://tool-outputs/rdc-receipt-';
const normalizeHash = (ref: InvestigationContentRef): string => ref.expectedHash.replace(/^sha256:/, '');

/** Main-owned key is never part of a tool result, IPC, prompt, or session artifact. */
function signingKey(): string {
  let key = secretStorageService.getSecret(KEY_REF);
  if (!key) {
    if (secretStorageService.hasSecretRecord(KEY_REF))
      throw new AppError('RDC_RECEIPT_KEY_UNAVAILABLE', 'existing signing key cannot be decrypted.');
    key = randomBytes(32).toString('hex');
    secretStorageService.setSecret(KEY_REF, key);
  }
  return key;
}
export class RdcExecutionReceipts {
  constructor(
    private readonly resolver: SessionArtifactResolver = sessionArtifactResolver,
    private readonly key: () => string = signingKey,
  ) {}
  prepare(): void {
    this.key();
  }
  write(receipt: RdcExecutionReceipt, signal?: AbortSignal): InvestigationContentRef {
    signal?.throwIfAborted();
    const body = JSON.stringify(receipt);
    const signature = createHmac('sha256', this.key()).update(body).digest('hex');
    const written = this.resolver.write(
      receipt.sessionId,
      RECEIPT_URI_PREFIX + randomUUID() + '.json',
      JSON.stringify({ body, signature }),
      { mimeType: 'application/json', signal },
    );
    return { uri: written.uri, expectedHash: 'sha256:' + written.hash };
  }
  read(sessionId: string, ref: InvestigationContentRef): RdcExecutionReceipt {
    return this.verify(sessionId, this.resolver.loadSync(sessionId, ref.uri, { expectedHash: normalizeHash(ref) }));
  }
  /**
   * Every receipt this session holds, each verified by its signature, ownership and digests. The signature is the
   * integrity proof, so no caller-supplied hash is involved; one unverifiable receipt fails the whole listing.
   */
  list(sessionId: string): RdcExecutionReceipt[] {
    return this.listWithRefs(sessionId).map(({ receipt }) => receipt);
  }
  listWithRefs(sessionId: string): Array<{ receipt: RdcExecutionReceipt; ref: InvestigationContentRef }> {
    return this.listEach(sessionId).map((entry) => {
      if ('error' in entry) throw entry.error;
      return entry;
    });
  }
  /**
   * Every receipt this session holds, each verified on its own: an unreadable or forged receipt is reported in place
   * instead of failing the listing, so a reader can show the receipts that do verify and count the rest.
   */
  listEach(sessionId: string): ReceiptListing[] {
    return this.resolver
      .list(sessionId, 'tool-outputs')
      .filter((uri) => uri.startsWith(RECEIPT_URI_PREFIX))
      .map((uri) => {
        try {
          const artifact = this.resolver.loadSync(sessionId, uri);
          return { receipt: this.verify(sessionId, artifact), ref: { uri, expectedHash: 'sha256:' + artifact.hash } };
        } catch (error) {
          return { uri, error };
        }
      });
  }
  private verify(sessionId: string, artifact: SessionArtifactLoad): RdcExecutionReceipt {
    if (artifact.category !== 'tool-outputs') throw new AppError('RDC_RECEIPT_INVALID', 'not a tool-output receipt');
    const parsed = RdcExecutionReceiptSchema.safeParse(
      openSignedRdcReceipt(artifact.bytes.toString('utf8'), this.key, 'RDC_RECEIPT_INVALID'),
    );
    if (!parsed.success)
      throw new AppError('RDC_RECEIPT_INVALID', `malformed receipt: ${z.prettifyError(parsed.error)}`);
    const receipt = parsed.data;
    if (
      receipt.sessionId !== sessionId ||
      rdcDigest(receipt.result) !== receipt.resultHash ||
      rdcDigest(receipt.args) !== receipt.argsFingerprint
    ) {
      throw new AppError('RDC_RECEIPT_INVALID', 'ownership or result mismatch');
    }
    return receipt;
  }
}
export const rdcExecutionReceipts = new RdcExecutionReceipts();

/**
 * Only changes made on this incarnation of the replay can affect its next experiment. A delegated lease reads the
 * receipts of the replay it borrowed, so the root and its child see the same signed changes.
 */
function onReplay(identity: RdcLeaseIdentity): (receipt: RdcExecutionReceipt) => boolean {
  const incarnation = replayIncarnation(identity);
  return (receipt) =>
    receipt.contextId === identity.contextId &&
    receipt.leaseVersion === incarnation.version &&
    receipt.replaySessionId === identity.runtimeContext?.replaySessionId;
}

export function receiptsForReplay(store: Pick<RdcExecutionReceipts, 'list'>, identity: RdcLeaseIdentity) {
  return store.list(replayIncarnation(identity).sessionId).filter(onReplay(identity));
}

/** The signed shader replacements in effect on a replay when an RDC call began. */
export interface RdcReplayState {
  activeReplacements: Array<{ replacementId: string; experimentId: string }>;
  /** Receipts on this session that did not verify, so the list above may be incomplete. */
  unreadableReceipts?: number;
}

/** The signed interventions a replay has seen, read in one pass: how many are in effect, and whether any was signed. */
export function replayInterventionHistory(
  store: Pick<RdcExecutionReceipts, 'listEach'>,
  identity: RdcLeaseIdentity,
): { active: number; signed: boolean; unreadableReceipts: number } {
  const entries = store.listEach(replayIncarnation(identity).sessionId);
  const receipts = entries.flatMap((entry) => ('error' in entry ? [] : [entry.receipt])).filter(onReplay(identity));
  return {
    active: outstandingInterventions(receipts).length,
    signed: receipts.some((receipt) => receipt.evidence.kind === 'intervention'),
    unreadableReceipts: entries.filter((entry) => 'error' in entry).length,
  };
}

/**
 * What the host knows about a replay's signed replacements at the start of a call, stamped onto every RDC output so a
 * reader can tell which experiment phase a reading belongs to. An unverifiable receipt is counted, not trusted.
 */
export function replayStateAt(
  store: Pick<RdcExecutionReceipts, 'listEach'>,
  identity: RdcLeaseIdentity,
): RdcReplayState {
  const entries = store.listEach(replayIncarnation(identity).sessionId);
  const receipts = entries.flatMap((entry) => ('error' in entry ? [] : [entry.receipt])).filter(onReplay(identity));
  const unreadable = entries.filter((entry) => 'error' in entry).length;
  return {
    activeReplacements: outstandingInterventions(receipts).map((receipt) => ({
      replacementId: receipt.evidence.replacementId,
      experimentId: receipt.experimentId,
    })),
    ...(unreadable ? { unreadableReceipts: unreadable } : {}),
  };
}

/** A signed change is outstanding until its own experiment reverts the same native replacement on this replay. */
export function outstandingInterventions(replayReceipts: readonly RdcExecutionReceipt[]) {
  return replayReceipts.filter(
    (change): change is RdcExecutionReceipt & { evidence: { kind: 'intervention'; replacementId: string } } => {
      const evidence = change.evidence;
      return (
        evidence.kind === 'intervention' &&
        !replayReceipts.some(
          (receipt) =>
            receipt.evidence.kind === 'rollback' &&
            receipt.evidence.replacementId === evidence.replacementId &&
            receipt.experimentId === change.experimentId &&
            receipt.startedAt >= change.completedAt,
        )
      );
    },
  );
}
