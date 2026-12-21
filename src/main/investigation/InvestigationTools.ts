import {
  INVESTIGATION_ARTIFACT_KINDS,
  INVESTIGATION_ARTIFACT_STATUSES,
  type ExperimentRecord,
  type InvestigationMission,
  type InvestigationRecord,
} from '@shared/types/renderdocInvestigation';
import {
  delegatedArtifactOwner,
  resolveDelegatedArtifactRead,
  recordDelegatedContentRead,
  grantDelegatedOutput,
  assertDelegatedRecordKind,
} from '../sessions/artifacts/DelegatedArtifactAccess';
import { resolveInvestigationKind } from './investigationKindRegistry';
import { InvestigationError, toInvestigationError } from './investigationErrors';
import { getInvestigationRecordJsonSchema } from './investigationRecordSchemas';
import { RECORD_ID_POLICIES, VISUAL_REPORT_EXAMPLE } from './investigationWriteGuides';
import { replayHostFacts, withHostWorldStateFacts, type ReplayHostFacts } from './worldStateHostFacts';
import { recordKeyOf } from './investigationRecordKeys';
import { investigationArtifactService, type InvestigationArtifactService } from './InvestigationArtifactService';
import {
  admitDelegatedSources,
  delegateLimits,
  grantedVersion,
  SETTLED_CHALLENGE_NOTE,
  settleDelegatedChallenge,
  writeAsDelegate,
} from './investigationDelegatedWrite';
import { prepareWrite, type RequestedWrite } from './investigationWritePreparation';
import type { AgentTool, AgentToolResult } from '../agent-runtime/agent/AgentTool';
export interface InvestigationToolDependencies {
  service: InvestigationArtifactService;
  /** The mission this turn works under (approved plan or planning Mission, inherited by delegated children). */
  turnMission?: () => InvestigationMission | null;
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
      'Read one session-owned investigation record by record id, artifactId or content URI; a record id reads its current version. For an open Experiment the owning session also receives its signed native calls in order, with the exact receipt references for executionEvidence.',
    parameters: {
      type: 'object',
      required: ['artifactId'],
      properties: {
        artifactId: {
          type: 'string',
          description:
            'Record id (current version), artifactId (that version) or session://investigation/records/…json',
        },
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

/** The write the model asked for, with ids and hashes left as it gave them; `prepareWrite` completes it. */
function requestedWrite(args: Record<string, unknown>): RequestedWrite {
  return {
    kind: asString(args.kind),
    mission: asString(args.mission),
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
}

/** Prepares the write for its writer (filling and replacing what the program holds), checks it, and writes it. */
function writeInvestigationRecord(
  service: InvestigationArtifactService,
  sessionId: string | null | undefined,
  args: Record<string, unknown>,
  turnMission: InvestigationMission | null,
  replay: ReplayHostFacts | null,
): { result: ReturnType<InvestigationArtifactService['writeRecord']>; notes: string[] } {
  let requested = requestedWrite(args);
  const host = requested.kind === 'world_state' && replay ? withHostWorldStateFacts(requested.record, replay) : null;
  if (host) requested = { ...requested, record: host.record };
  const owner = delegatedArtifactOwner(sessionId);
  if (!sessionId?.trim())
    throw new InvestigationError('INVESTIGATION_SESSION_DENIED', 'an owning session is required.');
  if (!owner) {
    const prepared = prepareWrite(service, sessionId, requested, null, turnMission);
    return {
      result: service.writeRecord(sessionId, prepared.input),
      notes: [...(host?.notes ?? []), ...prepared.notes],
    };
  }
  assertDelegatedRecordKind(sessionId, requested.kind);
  const settled = settleDelegatedChallenge(service, owner, sessionId, requested);
  if (settled) requested = settled;
  const prepared = prepareWrite(
    service,
    owner,
    requested,
    delegateLimits(service, owner, sessionId, settled !== null),
    turnMission,
  );
  admitDelegatedSources(service, owner, sessionId, prepared.input);
  const result = writeAsDelegate(service, owner, sessionId, prepared.input);
  grantDelegatedOutput(sessionId, result.contentUri, result.contentHash);
  const notes = [...(host?.notes ?? []), ...prepared.notes];
  return { result, notes: settled ? [...notes, SETTLED_CHALLENGE_NOTE.trim()] : notes };
}

function createInvestigationWriteTool(
  sessionId: string | null | undefined,
  deps: InvestigationToolDependencies,
): AgentTool {
  return {
    name: 'investigation_write',
    label: 'Write Investigation Artifact',
    description:
      "Write or version a session-owned rdc.investigation record through InvestigationArtifactService. Schema and invariants fail closed; ready is never set on invalid records. Writing a record id you may revise (your own, or the owning session's) again makes a new version of it; the result lists what the program filled in (mission, sourceRefs, hashes, provenance) and what it replaced. A delegated read grant does not authorize replacing a record its writer keeps: independent reviewers return findings and their own outputs, and the owning parent versions parent records.",
    parameters: {
      type: 'object',
      required: ['kind', 'title', 'summary', 'record'],
      properties: {
        kind: { type: 'string', description: 'Closed Kind Registry id, e.g. claim or experiment' },
        mission: {
          type: 'string',
          description:
            'debugger | analyzer | optimizer. Optional: taken from the record, the records it references, or the session when they agree.',
        },
        title: { type: 'string' },
        summary: { type: 'string' },
        record: { type: 'object', description: 'Record body matching the kind schema' },
        sourceRefs: {
          type: 'array',
          description:
            'Existing Investigation records a ready write rests on, each as {artifactId, expectedHash?}: artifactId may be a record id, an artifactId or a content URI, and expectedHash defaults to the current hash. Optional for a ready write: omitted, the current versions of the records the body names are cited. A record targetRef, worldStateId, or evidence artifactRefs does not replace these manifest provenance references.',
          items: {
            type: 'object',
            required: ['artifactId'],
            properties: {
              artifactId: {
                type: 'string',
                description: 'Record id, artifactId or session://investigation/records/…json',
              },
              expectedHash: {
                type: 'string',
                description:
                  'Source contentHash from investigation_read/list (sha256:<64 hex>). Omit to pin the current version; a hash that does not match is refused.',
              },
            },
          },
        },
        worldStateId: { type: 'string', description: 'WorldState id, artifactId or content URI' },
        supersedes: {
          type: 'string',
          description:
            'The record this write revises: a record id, any of its artifactIds or its content URI. The new version supersedes its current version. Writing an id you already hold, or an existing artifactId, does the same.',
        },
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
    async execute(_id, args, _signal, _onUpdate, context) {
      try {
        const identity = context?.rdcBinding?.identity;
        const { result, notes } = writeInvestigationRecord(
          deps.service,
          sessionId,
          args,
          deps.turnMission?.() ?? null,
          identity ? replayHostFacts(identity) : null,
        );
        const recordKey = recordKeyOf(result.manifest.kind, result.record);
        const resolved = (result.echo ?? []).map(
          (line) => `\nresolved\t${line.path}\t${line.label}\t${line.value}\t${line.source}`,
        );
        return textResult(
          `${result.manifest.artifactId}\t${result.manifest.kind}\t${result.manifest.status}\t${result.contentHash}${recordKey ? `\trecordKey=${recordKey}` : ''}${groupLocalizationNote(result.record)}${resolved.join('')}${notes.map((note) => `\n${note}`).join('')}`,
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
