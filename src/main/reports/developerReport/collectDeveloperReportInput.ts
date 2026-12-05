import { AppError } from '@shared/errors/appError';
import { splitPlanAppendix } from '@shared/utils/planAppendix';
import { figuresOf, type FigureSources } from '../../investigation/figures/investigationFigures';
import { readableRecord, resolveReport } from '../../investigation/reportResolution';
import { boundVisualReportView } from '../../investigation/visualReport/visualReportRead';
import type { InvestigationArtifactService } from '../../investigation/InvestigationArtifactService';
import type { InvestigationIndexEntry } from '../../investigation/investigationRecordKeys';
import type { InvestigationLookup } from '../../investigation/investigationInvariants';
import type { ExecutionOffer } from '../../sessions/run/executionOffer';
import type { DeveloperReportIndexEntry, DeveloperReportInput, DeveloperReportTask } from './developerReportTypes';
import type { TaskExecutionRecord, TaskRecord } from '../../agent-runtime/tasks/TaskContracts';
import type {
  ChallengeRecord,
  EvidencePack,
  InvestigationArtifactKind,
  InvestigationReport,
  MissionCheckpoint,
  ResolvedInvestigationReport,
  WorldState,
} from '@shared/types/renderdocInvestigation';

export type DeveloperReportRecords = Omit<DeveloperReportInput, 'language' | 'generatedAt' | 'images'>;

/** Where the export reads the session's facts. The Task store sits above this layer, so its reader is passed in. */
export interface DeveloperReportSources {
  investigation: InvestigationArtifactService;
  figures: Omit<FigureSources, 'currentEvidence'>;
  approvedOffer(sessionId: string): ExecutionOffer | null;
  readPlan(sessionId: string, uri: string, hash: string): string;
  readTasks(): Promise<{ tasks: TaskRecord[]; executions: TaskExecutionRecord[] }>;
}

/** Plan failures that mean the approved file no longer verifies; anything else fails the export. */
const PLAN_UNREADABLE: ReadonlySet<string> = new Set(['PLAN_NOT_FOUND', 'PLAN_HASH_MISMATCH']);

const live = (entries: readonly InvestigationIndexEntry[], kind: InvestigationArtifactKind) =>
  entries.filter((entry) => entry.kind === kind && entry.status !== 'superseded');

function readPlan(sessionId: string, sources: DeveloperReportSources): DeveloperReportRecords['plan'] {
  const offer = sources.approvedOffer(sessionId);
  if (!offer) return null;
  const { uri, hash } = offer.plan;
  try {
    return { uri, hash, body: splitPlanAppendix(sources.readPlan(sessionId, uri, hash)).body };
  } catch (error) {
    if (error instanceof AppError && PLAN_UNREADABLE.has(error.code)) return { uri, hash, body: null };
    throw error;
  }
}

function timelineTask(task: TaskRecord, executions: readonly TaskExecutionRecord[]): DeveloperReportTask {
  const own = executions.filter((execution) => execution.taskId === task.id).sort((a, b) => a.createdAt - b.createdAt);
  const last = own.at(-1);
  const result = own.filter((execution) => execution.result).at(-1)?.result;
  return {
    taskId: task.id,
    subject: task.subject,
    status: task.status,
    createdAt: task.createdAt,
    startedAt: own[0]?.createdAt ?? null,
    settledAt: last?.settledAt ?? null,
    modes: own.map((execution) => execution.mode),
    result: result ? { disposition: result.disposition, summary: result.summary } : null,
  };
}

/** The Task store is read whole or not at all; a store that fails to read is stated in the timeline chapter. */
async function readTimeline(sources: DeveloperReportSources): Promise<DeveloperReportTask[] | null> {
  try {
    const { tasks, executions } = await sources.readTasks();
    return tasks.map((task) => timelineTask(task, executions));
  } catch (error) {
    if (error instanceof AppError) return null;
    throw error;
  }
}

function closureWorldStates(
  lookup: InvestigationLookup,
  resolved: ResolvedInvestigationReport,
  checkpoint: MissionCheckpoint | null,
) {
  const ids = [
    ...resolved.evidence.map((item) => item.worldStateId),
    ...resolved.claims.map((claim) => claim.worldStateId),
    ...resolved.experiments.flatMap((experiment) => [
      experiment.baselineWorldStateId,
      experiment.variantWorldStateId,
      experiment.restoredWorldStateId,
    ]),
    ...(checkpoint ? [checkpoint.currentWorldStateId] : []),
  ];
  const unique = [...new Set(ids)];
  const worldStates: WorldState[] = unique.flatMap((id) => readableRecord(() => lookup.getWorldState(id)));
  return { worldStates, missingWorldStates: unique.length - worldStates.length };
}

/** Current challenges against the closure: each challenge's latest version, stale lifecycle records left out. */
function closureChallenges(
  service: InvestigationArtifactService,
  sessionId: string,
  entries: readonly InvestigationIndexEntry[],
  resolved: ResolvedInvestigationReport,
): ChallengeRecord[] {
  const targets = {
    claim: new Set(resolved.claims.map((claim) => claim.claimId)),
    evidence: new Set(resolved.evidence.map((item) => item.evidenceId)),
    experiment: new Set(resolved.experiments.map((experiment) => experiment.experimentId)),
  };
  const latest = new Map<string, InvestigationIndexEntry>();
  for (const entry of live(entries, 'challenge')) if (entry.status !== 'stale') latest.set(entry.recordKey, entry);
  return [...latest.values()]
    .flatMap((entry) => readableRecord(() => service.readRecord(sessionId, entry.artifactId).record as ChallengeRecord))
    .filter((challenge) => targets[challenge.targetRef.type].has(challenge.targetRef.id));
}

/** The mission's latest current checkpoint, read newest first until one of the report's mission verifies. */
function latestCheckpoint(
  service: InvestigationArtifactService,
  sessionId: string,
  entries: readonly InvestigationIndexEntry[],
  mission: InvestigationReport['mission'],
): { checkpoint: MissionCheckpoint; entry: InvestigationIndexEntry } | null {
  const newestFirst = live(entries, 'checkpoint').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const entry of newestFirst) {
    const [read] = readableRecord(() => service.readRecord(sessionId, entry.artifactId));
    if (read?.manifest.mission === mission) return { checkpoint: read.record as MissionCheckpoint, entry };
  }
  return null;
}

/** Index rows for the closure's records, each with the current artifact that holds it (a pack for packed evidence). */
function indexRows(
  service: InvestigationArtifactService,
  sessionId: string,
  entries: readonly InvestigationIndexEntry[],
  closure: Array<{ kind: InvestigationArtifactKind; id: string }>,
): DeveloperReportIndexEntry[] {
  const holder = (kind: InvestigationArtifactKind, id: string) =>
    live(entries, kind)
      .filter((entry) => entry.recordKey === id)
      .at(-1);
  let packs: Map<string, InvestigationIndexEntry> | undefined;
  const packed = (evidenceId: string) => {
    packs ??= new Map(
      live(entries, 'evidence_pack').flatMap((entry) =>
        readableRecord(() => service.readRecord(sessionId, entry.artifactId).record as EvidencePack).flatMap((pack) =>
          pack.items.map((item) => [item.evidenceId, entry] as const),
        ),
      ),
    );
    return packs.get(evidenceId);
  };
  return closure.map(({ kind, id }) => {
    const entry = holder(kind, id) ?? (kind === 'evidence' ? packed(id) : undefined);
    return entry ? { kind, id, artifactId: entry.artifactId, hash: entry.contentHash } : { kind, id, hash: '—' };
  });
}

/**
 * The records a developer report is composed from: the report at the hash the reader holds, its resolved closure and
 * figures, the world states, challenges and checkpoint around it, the approved plan and the session's Tasks. A related
 * record that no longer verifies is counted or marked; a failure of the report itself or the store fails the export.
 */
export async function collectDeveloperReportRecords(
  sessionId: string,
  artifactId: string,
  expectedHash: string,
  sources: DeveloperReportSources,
): Promise<DeveloperReportRecords> {
  const service = sources.investigation;
  const read = service.readRecord(sessionId, artifactId, expectedHash);
  if (read.manifest.kind !== 'report')
    throw new AppError('INVESTIGATION_EXPORT_KIND_MISMATCH', `${artifactId} is a ${read.manifest.kind}, not a report`);
  const record = read.record as InvestigationReport;
  const lookup = service.createLookup(sessionId);
  const resolved = resolveReport(lookup, record);
  const figureSources = { ...sources.figures, currentEvidence: () => service.currentEvidence(sessionId) };
  const figures = figuresOf(figureSources, sessionId, resolved);
  const entries = service.listForProjection(sessionId).artifacts;
  const visualReport = boundVisualReportView(
    {
      sessionId,
      sources: figureSources,
      lookup,
      entries,
      readRecord: (id, hash) => service.readRecord(sessionId, id, hash),
    },
    { artifactId, contentHash: read.contentHash },
  );
  const latest = latestCheckpoint(service, sessionId, entries, record.mission);
  const checkpoint = latest?.checkpoint ?? null;
  const { worldStates, missingWorldStates } = closureWorldStates(lookup, resolved, checkpoint);
  const challenges = closureChallenges(service, sessionId, entries, resolved);
  const records: DeveloperReportIndexEntry[] = [
    { kind: 'report', id: artifactId, artifactId, hash: read.contentHash },
    ...indexRows(service, sessionId, entries, [
      ...resolved.claims.map((claim) => ({ kind: 'claim' as const, id: claim.claimId })),
      ...resolved.evidence.map((item) => ({ kind: 'evidence' as const, id: item.evidenceId })),
      ...resolved.experiments.map((experiment) => ({ kind: 'experiment' as const, id: experiment.experimentId })),
      ...worldStates.map((worldState) => ({ kind: 'world_state' as const, id: worldState.worldStateId })),
      ...challenges.map((challenge) => ({ kind: 'challenge' as const, id: challenge.challengeId })),
    ]),
    ...(latest
      ? [
          {
            kind: 'checkpoint',
            id: latest.checkpoint.checkpointId,
            artifactId: latest.entry.artifactId,
            hash: latest.entry.contentHash,
          },
        ]
      : []),
  ];
  const plan = readPlan(sessionId, sources);
  const receipts = resolved.experiments.flatMap((experiment) =>
    Object.values(experiment.executionEvidence ?? {}).map((ref) => ({
      kind: 'receipt',
      id: ref.uri,
      hash: ref.expectedHash,
    })),
  );
  return {
    report: { manifest: read.manifest, record, contentHash: read.contentHash },
    resolved,
    figures,
    visualReport: visualReport ?? null,
    worldStates,
    missingWorldStates,
    challenges,
    checkpoint,
    plan,
    tasks: await readTimeline(sources),
    records: [...records, ...(plan ? [{ kind: 'plan', id: plan.uri, hash: plan.hash }] : []), ...receipts],
  };
}
