import {
  INVESTIGATION_ARTIFACT_KINDS,
  INVESTIGATION_ARTIFACT_STATUSES,
  type ChallengeRecord,
  type ExperimentRecord,
  type InvestigationMission,
  type InvestigationRecord,
} from '@shared/types/renderdocInvestigation';
import {
  delegatedArtifactOwner,
  resolveDelegatedArtifactRead,
  recordDelegatedContentRead,
  grantDelegatedOutput,
  assertDelegatedArtifactWrite,
  assertDelegatedRecordKind,
  isDelegatedChallenge,
  delegatedArtifactReferences,
} from '../sessions/artifacts/DelegatedArtifactAccess';
import { resolveInvestigationKind } from './investigationKindRegistry';
import { InvestigationError, toInvestigationError } from './investigationErrors';
import { getInvestigationRecordJsonSchema } from './investigationRecordSchemas';
import { RECORD_ID_POLICIES, VISUAL_REPORT_EXAMPLE } from './investigationWriteGuides';
import { recordKeyOf } from './investigationRecordKeys';
import {
  investigationArtifactService,
  type InvestigationArtifactService,
  type InvestigationIndexEntry,
  type InvestigationWriteInput,
} from './InvestigationArtifactService';
import type { InvestigationReadResult } from './investigationArtifactWrite';
import type { AgentTool, AgentToolResult } from '../agent-runtime/agent/AgentTool';

/**
 * A delegated child replaces no parent record, except two. One: the runner that signed an experiment closes the design its
 * parent wrote for it, under the same experimentId. Its five receipts are checked when the record is written.
 */
function settlesParentDesign(previous: InvestigationReadResult, input: InvestigationWriteInput): boolean {
  if (previous.manifest.kind !== 'experiment' || input.kind !== 'experiment') return false;
  const design = previous.record as ExperimentRecord;
  const closing = (input.record ?? {}) as { experimentId?: unknown; status?: unknown };
  return (
    (design.status === 'designed' || design.status === 'running') &&
    closing.experimentId === design.experimentId &&
    (closing.status === 'recorded' || closing.status === 'rolled_back')
  );
}

/**
 * The other exception: a review settles an open Challenge its delegation named (capsule challengeRefs) by writing the
 * same challengeId as resolved or wont_fix. The host supersedes the current open version and keeps what the Challenge
 * disputes, so the closing write cannot reword the record it closes.
 */
function settleDelegatedChallenge(
  service: InvestigationArtifactService,
  owner: string,
  sessionId: string,
  input: InvestigationWriteInput,
): InvestigationWriteInput | null {
  if (input.kind !== 'challenge') return null;
  const closing = (input.record ?? {}) as Partial<Record<keyof ChallengeRecord, unknown>>;
  if ((closing.status !== 'resolved' && closing.status !== 'wont_fix') || typeof closing.challengeId !== 'string')
    return null;
  const entry = service.currentRecordVersion(owner, 'challenge', closing.challengeId);
  if (!entry) return null;
  const open = service.readRecord(owner, entry.artifactId);
  const disputed = open.record as ChallengeRecord;
  if (disputed.status !== 'open' || !isDelegatedChallenge(sessionId, open.contentUri)) return null;
  const { challengeId, targetRef, challengeKind, statement, requiredFollowUp } = disputed;
  return {
    ...input,
    supersedes: entry.artifactId,
    artifactId: undefined,
    record: { ...closing, challengeId, targetRef, challengeKind, statement, requiredFollowUp, impact: undefined },
  };
}

/**
 * What a delegated child may write: only the kinds its profile declares, citing only records it was granted, and no
 * replacement of a record it did not write, apart from the two settlements above.
 */
function admitDelegatedWrite(
  service: InvestigationArtifactService,
  owner: string,
  sessionId: string,
  input: InvestigationWriteInput,
): { input: InvestigationWriteInput; note: string } {
  assertDelegatedRecordKind(sessionId, input.kind);
  for (const ref of input.sourceRefs ?? []) {
    const source = service.readRecord(owner, ref.artifactId, ref.expectedHash);
    resolveDelegatedArtifactRead(sessionId, source.contentUri, source.contentHash);
  }
  const settled = settleDelegatedChallenge(service, owner, sessionId, input);
  if (settled)
    return {
      input: settled,
      note: '\nsettled\tthe delegated open Challenge, keeping its target, kind, statement and follow-up',
    };
  if (input.supersedes) {
    const previous = service.readRecord(owner, input.supersedes);
    if (!settlesParentDesign(previous, input)) assertDelegatedArtifactWrite(sessionId, previous.contentUri);
  }
  if (input.artifactId) {
    const existing = service.list(owner).find((item) => item.artifactId === input.artifactId);
    if (existing) assertDelegatedArtifactWrite(sessionId, service.readRecord(owner, existing.artifactId).contentUri);
  }
  return { input, note: '' };
}

/**
 * The version a delegated child reads when it names a record by its id: the current one when its delegation granted
 * it, else the newest version the delegation granted. An artifactId names one version exactly.
 */
function grantedVersion(
  service: InvestigationArtifactService,
  owner: string,
  sessionId: string,
  id: string,
  expectedHash?: string,
): InvestigationIndexEntry {
  const current = service.resolveRecordRef(owner, id, expectedHash);
  const granted = new Set((delegatedArtifactReferences(sessionId) ?? []).map((ref) => ref.uri));
  if (current.artifactId === id || granted.has(current.contentUri)) return current;
  return (
    service.recordVersions(owner, current.kind, current.recordKey).findLast((entry) => granted.has(entry.contentUri)) ??
    current
  );
}

/** Record ids in a write's references become the artifactIds they name, so provenance always pins one version. */
function withArtifactRefs(
  service: InvestigationArtifactService,
  session: string | null | undefined,
  input: InvestigationWriteInput,
): InvestigationWriteInput {
  const artifactIdOf = (id: string, expectedHash?: string) =>
    service.findRecordRef(session, id, expectedHash)?.artifactId ?? id;
  return {
    ...input,
    sourceRefs: input.sourceRefs?.map((ref) => ({
      ...ref,
      artifactId: artifactIdOf(ref.artifactId, ref.expectedHash),
    })),
    supersedes: input.supersedes && artifactIdOf(input.supersedes),
  };
}

/**
 * A delegated child that reuses a record id it did not write cannot follow the usual advice to supersede it, so the
 * duplicate-id refusal says what it can do instead.
 */
function writeAsDelegate(service: InvestigationArtifactService, owner: string, input: InvestigationWriteInput) {
  try {
    return service.writeRecord(owner, input);
  } catch (error) {
    const mapped = toInvestigationError(error);
    if (mapped.code !== 'INVESTIGATION_DUPLICATE_ID') throw mapped;
    throw new InvestigationError(
      'INVESTIGATION_DUPLICATE_ID',
      `${mapped.message.replace(/^INVESTIGATION_DUPLICATE_ID:\s*/, '')}. A record you did not write stays its writer's: give your record a new id and cite the original in sourceRefs, or return the revision in your result for the delegating Agent to write.`,
    );
  }
}

export const INVESTIGATION_TOOL_IDS = [
  'investigation_schema',
  'investigation_read',
  'investigation_write',
  'investigation_list',
] as const;

export interface InvestigationToolDependencies {
  service: InvestigationArtifactService;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function textResult<TDetails>(text: string, details: TDetails, isError = false): AgentToolResult<TDetails> {
  return { content: [{ type: 'text', text }], isError, details };
}

/**
 * debugger-causal-method's rule for an intervention that changes several variables, given where it applies: in the
 * result of writing such an Experiment.
 */
const GROUP_LOCALIZATION_NOTE =
  'This Experiment changes several variables at once, so its result is group localization: record it as an observation, write no causal Claim, delegate no Verifier review, and narrow to a single variable. Only a single-variable Experiment yields a causal Claim for review.';

function groupLocalizationNote(record: InvestigationRecord): string {
  return 'changedVariables' in record && record.changedVariables.length > 1 ? `\n${GROUP_LOCALIZATION_NOTE}` : '';
}

function errorResult(error: unknown): AgentToolResult<Record<string, unknown>> {
  const mapped = toInvestigationError(error);
  return textResult(
    mapped.message,
    {
      ok: false,
      code: mapped.code,
      invariantId: mapped.invariantId,
      details: mapped.details,
    },
    true,
  );
}

function parseWriteStatus(value: unknown): 'draft' | 'ready' {
  if (value == null || value === '') return 'draft';
  const status = asString(value);
  if (status === 'draft' || status === 'ready') return status;
  throw new InvestigationError('INVESTIGATION_SCHEMA_INVALID', `illegal status "${asString(value) || String(value)}"`);
}

function parseListFilter(value: unknown, field: 'kind' | 'status'): string | undefined {
  if (value == null || value === '') return undefined;
  const parsed = asString(value);
  if (parsed === 'any') return undefined;
  const allowed = field === 'kind' ? INVESTIGATION_ARTIFACT_KINDS : INVESTIGATION_ARTIFACT_STATUSES;
  if (allowed.some((entry) => entry === parsed)) return parsed;
  throw new InvestigationError(
    field === 'kind' ? 'INVESTIGATION_KIND_UNKNOWN' : 'INVESTIGATION_SCHEMA_INVALID',
    `invalid ${field} filter "${parsed || String(value)}"; use "any" or omit ${field} to include all ${field === 'status' ? 'statuses' : 'kinds'}`,
  );
}

function defaultDependencies(): InvestigationToolDependencies {
  return { service: investigationArtifactService };
}

export function createInvestigationTools(
  sessionId?: string | null,
  overrides: Partial<InvestigationToolDependencies> = {},
): AgentTool[] {
  const deps: InvestigationToolDependencies = { ...defaultDependencies(), ...overrides };
  return [
    createInvestigationSchemaTool(),
    createInvestigationReadTool(sessionId, deps),
    createInvestigationWriteTool(sessionId, deps),
    createInvestigationListTool(sessionId, deps),
  ];
}

function createInvestigationSchemaTool(): AgentTool {
  return {
    name: 'investigation_schema',
    label: 'Read Investigation Schema',
    description:
      'Read the authoritative rdc.investigation input shape for one kind. This does not read records; use tool_search to activate investigation_read or investigation_list for existing records, or investigation_write to save one.',
    parameters: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'string', description: 'Closed Kind Registry id, such as world_state or evidence' },
      },
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'none',
      category: 'search',
      requiresApproval: false,
    },
    async execute(_id, args) {
      const entry = resolveInvestigationKind(asString(args.kind));
      if (!entry)
        return errorResult(
          new InvestigationError('INVESTIGATION_SCHEMA_INVALID', `unknown kind "${asString(args.kind)}"`),
        );
      const recordSchema = getInvestigationRecordJsonSchema(entry.recordType);
      const nextStep =
        'Schema only. To retrieve an existing record, use tool_search query=investigation_read; to enumerate records, use tool_search query=investigation_list; to save a record, use tool_search query=investigation_write. Repeating this call does not retrieve record content.';
      const recordIdPolicy = RECORD_ID_POLICIES[entry.kind];
      const example = entry.kind === 'visual_report' ? VISUAL_REPORT_EXAMPLE : undefined;
      const body = { kind: entry.kind, recordType: entry.recordType, nextStep, recordIdPolicy, example };
      return textResult(JSON.stringify({ ...body, schema: recordSchema }), { ok: true, ...body, schema: recordSchema });
    },
  };
}

function createInvestigationReadTool(
  sessionId: string | null | undefined,
  deps: InvestigationToolDependencies,
): AgentTool {
  return {
    name: 'investigation_read',
    label: 'Read Investigation Artifact',
    description:
      'Read one session-owned investigation record by artifactId. For an open Experiment the owning session also receives its signed native calls in order, with the exact receipt references for executionEvidence.',
    parameters: {
      type: 'object',
      required: ['artifactId'],
      properties: {
        artifactId: { type: 'string', description: 'Investigation artifact id' },
        expectedHash: {
          type: 'string',
          description:
            'Optional SHA-256 of the record bytes. A delegated read uses its frozen grant hash and accepts a matching expectedHash.',
        },
      },
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'none',
      category: 'search',
      requiresApproval: false,
    },
    async execute(_id, args) {
      try {
        const artifactId = asString(args.artifactId);
        if (!artifactId)
          return errorResult(new InvestigationError('INVESTIGATION_SCHEMA_INVALID', 'artifactId is required'));
        const expectedHash = asString(args.expectedHash) || undefined;
        const owner = delegatedArtifactOwner(sessionId);
        const entry = owner
          ? grantedVersion(deps.service, owner, sessionId!, artifactId, expectedHash)
          : deps.service.resolveRecordRef(sessionId, artifactId, expectedHash);
        const scope = sessionId
          ? resolveDelegatedArtifactRead(sessionId, entry.contentUri, expectedHash)
          : { sessionId, expectedHash };
        const result = deps.service.readRecord(scope.sessionId, entry.artifactId, scope.expectedHash);
        if (sessionId) recordDelegatedContentRead(sessionId, result.contentUri, result.contentHash);
        const experiment = result.manifest.kind === 'experiment' ? (result.record as ExperimentRecord) : undefined;
        const signedCalls =
          scope.sessionId === sessionId &&
          sessionId &&
          (experiment?.status === 'designed' || experiment?.status === 'running')
            ? deps.service.signedExperimentCalls(sessionId, new Set([experiment.experimentId]))
            : undefined;
        const metadata = {
          artifactId: entry.artifactId,
          recordKey: entry.recordKey || null,
          status: result.manifest.status,
          contentRef: result.contentUri,
          contentHash: result.contentHash,
          supersedes: result.manifest.supersedes ?? null,
        };
        return textResult(
          `${result.manifest.kind}\t${result.manifest.status}\t${result.manifest.title}\nmetadata\t${JSON.stringify(metadata)}\n${JSON.stringify(result.record)}` +
            (signedCalls?.length
              ? `\nSigned native calls for this experiment (chronological): ${JSON.stringify(signedCalls)}`
              : ''),
          {
            ok: true,
            artifactId: entry.artifactId,
            manifest: result.manifest,
            record: result.record,
            contentUri: result.contentUri,
            contentHash: result.contentHash,
            signedCalls,
          },
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}

function createInvestigationWriteTool(
  sessionId: string | null | undefined,
  deps: InvestigationToolDependencies,
): AgentTool {
  return {
    name: 'investigation_write',
    label: 'Write Investigation Artifact',
    description:
      'Write or version a session-owned rdc.investigation record through InvestigationArtifactService. Schema and invariants fail closed; ready is never set on invalid records. A delegated read grant does not authorize replacing its source record. Independent reviewers return findings and their own outputs; the owning parent versions parent records.',
    parameters: {
      type: 'object',
      required: ['kind', 'mission', 'title', 'summary', 'record'],
      properties: {
        kind: { type: 'string', description: 'Closed Kind Registry id, e.g. claim or experiment' },
        mission: { type: 'string', description: 'debugger | analyzer | optimizer' },
        title: { type: 'string' },
        summary: { type: 'string' },
        record: { type: 'object', description: 'Record body matching the kind schema' },
        sourceRefs: {
          type: 'array',
          description:
            'Required and non-empty for ready writes, including Challenges. Cite existing Investigation artifacts as {artifactId, expectedHash} from investigation_read/list. A record targetRef, worldStateId, or evidence artifactRefs does not replace these manifest provenance references.',
          items: {
            type: 'object',
            required: ['artifactId', 'expectedHash'],
            properties: {
              artifactId: { type: 'string' },
              expectedHash: {
                type: 'string',
                description:
                  'Exact source contentHash from investigation_read/list, including the sha256: prefix (sha256:<64 hex>). Required for ready writes.',
              },
            },
          },
        },
        worldStateId: { type: 'string' },
        supersedes: { type: 'string' },
        status: {
          type: 'string',
          description:
            'Artifact readiness: draft or ready. Ready requires at least one valid sourceRefs entry; this is separate from Challenge record.status=open/resolved/wont_fix.',
        },
        artifactId: { type: 'string' },
      },
    },
    permissionHint: 'session_mutation',
    spec: {
      isReadOnly: false,
      concurrency: 'exclusive',
      isDestructive: false,
      sideEffect: 'session',
      category: 'system',
      requiresApproval: false,
    },
    async execute(_id, args) {
      try {
        const requested: InvestigationWriteInput = {
          kind: asString(args.kind),
          mission: asString(args.mission) as InvestigationMission,
          title: asString(args.title),
          summary: asString(args.summary),
          record: args.record,
          sourceRefs: Array.isArray(args.sourceRefs)
            ? args.sourceRefs.map((entry) => ({
                artifactId: asString((entry as { artifactId?: unknown }).artifactId),
                expectedHash: asString((entry as { expectedHash?: unknown }).expectedHash),
              }))
            : undefined,
          worldStateId: asString(args.worldStateId) || undefined,
          supersedes: asString(args.supersedes) || undefined,
          status: parseWriteStatus(args.status),
          artifactId: asString(args.artifactId) || undefined,
        };
        const owner = delegatedArtifactOwner(sessionId);
        const referenced = withArtifactRefs(deps.service, owner ?? sessionId, requested);
        const { input, note } =
          owner && sessionId
            ? admitDelegatedWrite(deps.service, owner, sessionId, referenced)
            : { input: referenced, note: '' };
        const result = owner ? writeAsDelegate(deps.service, owner, input) : deps.service.writeRecord(sessionId, input);
        if (owner && sessionId) grantDelegatedOutput(sessionId, result.contentUri, result.contentHash);
        const recordKey = recordKeyOf(result.manifest.kind, result.record);
        const resolved = (result.echo ?? []).map(
          (line) => `\nresolved\t${line.path}\t${line.label}\t${line.value}\t${line.source}`,
        );
        return textResult(
          `${result.manifest.artifactId}\t${result.manifest.kind}\t${result.manifest.status}\t${result.contentHash}${recordKey ? `\trecordKey=${recordKey}` : ''}${groupLocalizationNote(result.record)}${resolved.join('')}${note}`,
          { ok: true, ...result },
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}

function createInvestigationListTool(
  sessionId: string | null | undefined,
  deps: InvestigationToolDependencies,
): AgentTool {
  return {
    name: 'investigation_list',
    label: 'List Investigation Artifacts',
    description:
      'List session-owned rdc.investigation artifact manifests with contentUri and contentHash. Kind filters select artifact kinds, not records embedded in a ClaimSet. Use kind/status "any" (or omit a filter) to include every value; invalid filters fail instead of looking like an empty session. To delegate a record for child investigation_read, place its exact contentUri in the Capsule read refs; an artifactId in scope does not grant access. Does not invent a graph.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['any', ...INVESTIGATION_ARTIFACT_KINDS],
          description: 'Exact kind, or "any" for all kinds.',
        },
        status: {
          type: 'string',
          enum: ['any', ...INVESTIGATION_ARTIFACT_STATUSES],
          description: 'Exact status, or "any" for all statuses.',
        },
      },
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'none',
      category: 'search',
      requiresApproval: false,
    },
    async execute(_id, args) {
      try {
        const owner = delegatedArtifactOwner(sessionId);
        const kind = parseListFilter(args.kind, 'kind');
        const status = parseListFilter(args.status, 'status');
        const items = deps.service
          .list(owner ?? sessionId, {
            kind,
            status,
          })
          .filter((item) => {
            if (!owner || !sessionId) return true;
            const result = deps.service.readRecord(owner, item.artifactId);
            try {
              resolveDelegatedArtifactRead(sessionId, result.contentUri, result.contentHash);
              return true;
            } catch {
              return false;
            }
          });
        const lines = items.map((item) =>
          JSON.stringify({
            artifactId: item.artifactId,
            kind: item.kind,
            status: item.status,
            recordKey: item.recordKey,
            contentUri: item.contentUri,
            contentHash: item.contentHash,
            supersedes: item.supersedes ?? null,
          }),
        );
        const summary =
          lines.length > 0
            ? `artifacts\t${items.length}\n${lines.join('\n')}`
            : kind || status
              ? 'No Investigation artifacts match the requested filters.'
              : 'No Investigation artifacts in this session.';
        const claimSetNote =
          kind === 'claim'
            ? '\nThis filter lists standalone Claim artifacts only. Current ClaimSet items are also ClaimRecord sources; list and read an accessible claim_set to use its members.'
            : '';
        return textResult(summary + claimSetNote, { ok: true, count: items.length, artifacts: items });
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
