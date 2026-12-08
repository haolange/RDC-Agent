import { code, demoteHeadings, duration, field, heading, offset, table } from './developerReportMarkdown';
import { imageLabel, type ImageAssets } from './developerReportAssets';
import type { DeveloperReportText } from './developerReportText';
import type { DeveloperReportInput, DeveloperReportTask } from './developerReportTypes';
import type { ClaimRecord, EvidenceRecord, WorldState } from '@shared/types/renderdocInvestigation';

/** The chapters every report has, in the order an engineer audits one: what was asked, on what, how, what was found. */

const codes = (values: readonly string[]): string => (values.length ? values.map(code).join(', ') : '—');

function section(t: DeveloperReportText, title: string, body: string | null): string {
  return `${heading(2, title)}\n\n${body?.trim() ? body.trim() : t('notRecorded')}`;
}

export function goalPlanChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  const goal = input.checkpoint?.goal.trim() || t('notRecorded');
  const plan = input.plan
    ? [
        input.plan.body === null ? t('planUnreadable') : demoteHeadings(input.plan.body, 3),
        field(t('planSource'), `${code(input.plan.uri)} · ${code(input.plan.hash)}`),
      ].join('\n\n')
    : t('notRecorded');
  return [heading(2, t('goalPlan')), heading(3, t('goal')), goal, heading(3, t('plan')), plan].join('\n\n');
}

function benchmark(t: DeveloperReportText, worldState: WorldState): string {
  const value = worldState.benchmark;
  if ('status' in value) return t('benchmarkNotMeasured', { reason: value.reason });
  const vsync =
    typeof value.vsync === 'boolean' ? `vsync ${value.vsync ? 'on' : 'off'}` : `vsync ${value.vsync.status}`;
  return `${value.resolution}, ${vsync}, warmup ${value.warmup}, ${value.samplingProtocol}`;
}

export function environmentChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  if (!input.worldStates.length && !input.missingWorldStates) return section(t, t('environment'), null);
  const rows = input.worldStates.map((worldState) => [
    code(worldState.worldStateId),
    code(worldState.kind),
    code(worldState.captureRef),
    [worldState.replay.adapter, worldState.replay.driver, worldState.replay.device].join(' / '),
    code(worldState.validity),
    benchmark(t, worldState),
  ]);
  const parts = [
    rows.length
      ? table([t('worldState'), t('kind'), t('capture'), t('replayDevice'), t('validity'), t('benchmark')], rows)
      : '',
    input.missingWorldStates ? t('missingWorldStates', { count: input.missingWorldStates }) : '',
  ];
  return section(t, t('environment'), parts.filter(Boolean).join('\n\n'));
}

function taskRow(t: DeveloperReportText, task: DeveloperReportTask, origin: number): string[] {
  const started = task.startedAt;
  const span =
    started === null
      ? task.status === 'pending'
        ? t('notStarted')
        : '—'
      : task.settledAt === null
        ? t('running')
        : duration(task.settledAt - started);
  const result = task.result ? `${code(task.result.disposition)} ${task.result.summary}`.trim() : '—';
  return [
    offset((started ?? task.createdAt) - origin),
    span,
    task.subject,
    code(task.status),
    codes(task.modes),
    result,
  ];
}

/** Tasks in the order they started, timed from the first: the investigation's real course, not its plan. */
export function timelineChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  if (input.tasks === null) return section(t, t('timeline'), t('timelineUnreadable'));
  if (!input.tasks.length) return section(t, t('timeline'), null);
  const tasks = [...input.tasks].sort(
    (a, b) => (a.startedAt ?? a.createdAt) - (b.startedAt ?? b.createdAt) || a.taskId.localeCompare(b.taskId),
  );
  const origin = Math.min(...tasks.map((task) => task.startedAt ?? task.createdAt));
  const body = [
    `T+00:00 = ${new Date(origin).toISOString()}`,
    table(
      [t('start'), t('duration'), t('task'), t('status'), t('execution'), t('result')],
      tasks.map((task) => taskRow(t, task, origin)),
    ),
  ].join('\n\n');
  return section(t, t('timeline'), body);
}

/** The report contract's four reader sections, written as recorded. */
export function contractChapters(input: DeveloperReportInput, t: DeveloperReportText): string[] {
  const contract = input.report.record.reportContract;
  const waivedChapter = waivedChecksChapter(input, t);
  return [
    section(t, t('conclusion'), contract?.conclusion ?? null),
    section(t, t('evidenceNotes'), contract?.evidence ?? null),
    section(t, t('verificationCoverage'), contract?.verification ?? null),
    ...(waivedChapter ? [waivedChapter] : []),
    section(t, t('limitations'), contract?.limitations ?? null),
  ];
}

function waivedChecksChapter(input: DeveloperReportInput, t: DeveloperReportText): string | null {
  const entries = new Map<string, { check: string; reason: string; userMessageId: string }>();
  for (const item of [...(input.checkpoint?.waivedChecks ?? []), ...(input.report.record.waivedChecks ?? [])]) {
    entries.set(`${item.check}:${item.userMessageId}`, item);
  }
  if (!entries.size) return null;
  const rows = [...entries.values()].map((item) => [code(item.check), item.reason, code(item.userMessageId)]);
  return section(t, t('waivedByUser'), table([t('waivedCheck'), t('waivedReason'), t('waivedByMessage')], rows));
}

function evidenceItem(input: DeveloperReportInput, t: DeveloperReportText, assets: ImageAssets, item: EvidenceRecord) {
  const figure = input.figures.evidence.find((entry) => entry.evidenceId === item.evidenceId);
  const fields = [
    field(t('observation'), code(item.observationKind)),
    field(t('epistemic'), code(item.epistemicStatus)),
    field(t('strength'), code(item.strength)),
    field(t('source'), `${code(item.source.kind)} ${item.source.name}`),
    field(t('worldState'), code(item.worldStateId)),
    ...(item.region ? [field(t('region'), `${code(item.region.kind)} ${item.region.spec}`)] : []),
    ...(item.stale ? [field(t('stale'), t('yes'))] : []),
  ];
  const images = (figure?.images ?? []).map((image) => assets.embed(image, imageLabel(t, image)));
  return [heading(3, item.evidenceId), item.summary, fields.join('\n'), ...images].filter(Boolean).join('\n\n');
}

export function evidenceChapter(input: DeveloperReportInput, t: DeveloperReportText, assets: ImageAssets): string {
  const missing = input.resolved.missing.evidence;
  if (!input.resolved.evidence.length && !missing) return section(t, t('evidence'), null);
  const parts = [
    ...input.resolved.evidence.map((item) => evidenceItem(input, t, assets, item)),
    missing ? t('missingEvidence', { count: missing }) : '',
  ];
  return section(t, t('evidence'), parts.filter(Boolean).join('\n\n'));
}

function scopeText(claim: ClaimRecord): string {
  const entries = Object.entries(claim.scope).filter((entry): entry is [string, string] => Boolean(entry[1]));
  return entries.length ? entries.map(([key, value]) => `${key}: ${value}`).join(', ') : '—';
}

function rootCauseTable(t: DeveloperReportText, rootCause: NonNullable<ClaimRecord['rootCause']>): string {
  return table(
    [t('rootCause'), ''],
    [
      [t('trigger'), rootCause.trigger],
      [t('faultLocation'), rootCause.faultLocation],
      [t('failureMechanism'), rootCause.failureMechanism],
      [t('propagation'), rootCause.propagation],
      [t('manifestation'), rootCause.manifestation],
      [t('scope'), rootCause.scope],
      [t('counterfactualEvidence'), rootCause.counterfactualEvidence],
    ],
  );
}

function claimItem(t: DeveloperReportText, claim: ClaimRecord): string {
  const fields = [
    field(t('claimKind'), code(claim.claimKind)),
    field(t('verification'), code(claim.verification)),
    field(t('epistemic'), code(claim.epistemic)),
    field(t('confidence'), code(claim.confidence)),
    field(t('worldState'), code(claim.worldStateId)),
    field(t('scope'), scopeText(claim)),
    field(t('evidenceRefs'), codes(claim.evidenceIds ?? [])),
    ...(claim.decision ? [field(t('decision'), `${code(claim.decision.verdict)} ${claim.decision.reason}`)] : []),
  ];
  return [
    heading(3, claim.claimId),
    claim.statement,
    fields.join('\n'),
    claim.rootCause ? rootCauseTable(t, claim.rootCause) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function claimsChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  const missing = input.resolved.missing.claims;
  if (!input.resolved.claims.length && !missing) return section(t, t('claims'), null);
  const parts = [
    ...input.resolved.claims.map((claim) => claimItem(t, claim)),
    missing ? t('missingClaims', { count: missing }) : '',
  ];
  return section(t, t('claims'), parts.filter(Boolean).join('\n\n'));
}

export function challengesChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  if (!input.challenges.length) return section(t, t('challenges'), null);
  const rows = input.challenges.map((challenge) => [
    `${code(challenge.targetRef.type)} ${code(challenge.targetRef.id)}`,
    code(challenge.challengeKind),
    challenge.statement,
    code(challenge.status),
    challenge.requiredFollowUp ?? '—',
  ]);
  return section(t, t('challenges'), table([t('target'), t('kind'), t('statement'), t('status'), t('followUp')], rows));
}

/** Every record and file the document draws on, with the identity that finds the exact bytes again. */
export function indexChapter(input: DeveloperReportInput, t: DeveloperReportText, assets: ImageAssets): string {
  const rows = [
    ...input.records.map((entry) => [
      code(entry.kind),
      code(entry.id),
      entry.artifactId ? code(entry.artifactId) : '—',
      code(entry.hash),
    ]),
    ...assets.list().map((asset) => [code('image'), code(asset.uri), asset.path, code(asset.expectedHash)]),
  ];
  return section(t, t('index'), table([t('kind'), 'ID', t('artifact'), t('hash')], rows));
}
