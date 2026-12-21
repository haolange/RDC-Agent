import { citationLabel, claimsOf } from './claimCitations';
import { experimentWorldStateIds } from './investigationInvariants';
import type {
  ChallengeRecord,
  ClaimCitation,
  ClaimRecord,
  ClaimSet,
  EvidencePack,
  EvidenceRecord,
  ExperimentRecord,
  InvestigationRecord,
  InvestigationReport,
} from '@shared/types/renderdocInvestigation';
import type { InvestigationArtifactService } from './InvestigationArtifactService';

export const REVIEW_CLOSURE_MAX_ADDED_REFS = 64;

export interface ReviewEvidenceClosure {
  /** Granted refs plus the dependencies added by the runtime, in discovery order. */
  refs: string[];
  /** Dependencies that were found but not granted, with the reason. */
  omitted: Array<{ uri: string; reason: 'limit' | 'outside-parent-grant' }>;
  /** Required experiment material that could not be granted; a review given part of an experiment cannot judge it. */
  missing: string[];
}

interface Node {
  uri: string;
  kind: string;
  record: unknown;
}

interface GraphIndex {
  nodes: Map<string, Node>;
  claim: Map<string, string[]>;
  evidence: Map<string, string>;
  experiment: Map<string, string>;
  worldState: Map<string, string>;
  evidenceForClaim: Map<string, string[]>;
  evidenceForWorldState: Map<string, string[]>;
  openChallengesFor: Map<string, string[]>;
}

/** The owner's active records, indexed by the ids other records use to reference them. */
function indexGraph(service: InvestigationArtifactService, ownerSessionId: string): GraphIndex {
  const byId: GraphIndex = {
    nodes: new Map<string, Node>(),
    claim: new Map<string, string[]>(),
    evidence: new Map<string, string>(),
    experiment: new Map<string, string>(),
    worldState: new Map<string, string>(),
    evidenceForClaim: new Map<string, string[]>(),
    evidenceForWorldState: new Map<string, string[]>(),
    openChallengesFor: new Map<string, string[]>(),
  };
  const push = <K>(map: Map<K, string[]>, key: K, uri: string) => map.set(key, [...(map.get(key) ?? []), uri]);
  for (const read of service.readGraphRecords(ownerSessionId)) {
    if (read.manifest.status !== 'ready' && read.manifest.status !== 'draft') continue;
    const { contentUri: uri, record } = read;
    byId.nodes.set(uri, { uri, kind: read.manifest.kind, record });
    if (read.manifest.kind === 'claim') push(byId.claim, (record as ClaimRecord).claimId, uri);
    if (read.manifest.kind === 'claim_set')
      for (const item of (record as ClaimSet).items) push(byId.claim, item.claimId, uri);
    const evidenceItems =
      read.manifest.kind === 'evidence'
        ? [record as EvidenceRecord]
        : read.manifest.kind === 'evidence_pack'
          ? (record as EvidencePack).items
          : [];
    for (const evidence of evidenceItems) {
      byId.evidence.set(evidence.evidenceId, uri);
      push(byId.evidenceForWorldState, evidence.worldStateId, uri);
      for (const claimId of evidence.claimIds) push(byId.evidenceForClaim, claimId, uri);
    }
    if (read.manifest.kind === 'experiment') byId.experiment.set((record as ExperimentRecord).experimentId, uri);
    if (read.manifest.kind === 'world_state')
      byId.worldState.set((record as { worldStateId: string }).worldStateId, uri);
    if (read.manifest.kind === 'challenge' && (record as ChallengeRecord).status === 'open') {
      const target = (record as ChallengeRecord).targetRef;
      push(byId.openChallengesFor, `${target.type}:${target.id}`, uri);
    }
  }
  return byId;
}

/**
 * Follow the investigation records a reviewer was granted to the records and raw artifacts they
 * depend on: claims to their supporting evidence and experiments, evidence to its world state and
 * tool outputs, experiments to their signed execution receipts and verification evidence, and
 * Challenges or reports to what they target. A claim, evidence or experiment also brings the open
 * Challenges against it, so a later review can resolve them. Only existing, active records are followed. A raw
 * artifact that is not a record is expanded to what it lists, such as a tool receipt's images.
 *
 * An experiment's material set is required and does not count against the limit: the experiment, its phase world
 * states, the Evidence bound to them with their raw readings, its signed receipts with their images and its rollback
 * verification. Required material outside the parent's grant is reported in `missing`.
 */
export function reviewEvidenceClosure(
  service: InvestigationArtifactService,
  ownerSessionId: string,
  granted: readonly string[],
  canGrant: (uri: string) => boolean = () => true,
  expand: (uri: string) => readonly string[] = () => [],
): ReviewEvidenceClosure {
  const byId = indexGraph(service, ownerSessionId);
  const nodes = byId.nodes;
  const result: string[] = [...new Set(granted)];
  const state = new Map<string, 'granted' | 'limit' | 'outside'>(result.map((uri) => [uri, 'granted']));
  const omitted = new Map<string, ReviewEvidenceClosure['omitted'][number]['reason']>();
  const missing = new Set<string>();
  const requiredDone = new Set<string>();
  const queue: Array<{ uri: string; required: boolean }> = result.map((uri) => ({ uri, required: false }));
  let added = 0;
  const grant = (uri: string, required: boolean) => {
    state.set(uri, 'granted');
    omitted.delete(uri);
    result.push(uri);
    queue.push({ uri, required });
    if (required) requiredDone.add(uri);
  };
  const visit = (uri: string | undefined, required = false) => {
    if (!uri) return;
    const current = state.get(uri);
    if (current === 'granted') {
      // Material first reached as optional becomes required: walk it again so its own material is required too.
      if (required && !requiredDone.has(uri)) {
        requiredDone.add(uri);
        queue.push({ uri, required });
      }
      return;
    }
    if (current === 'outside' || (current === undefined && !canGrant(uri))) {
      state.set(uri, 'outside');
      omitted.set(uri, 'outside-parent-grant');
      if (required) missing.add(uri);
      return;
    }
    if (required) return grant(uri, true);
    if (current === 'limit') return;
    if (added >= REVIEW_CLOSURE_MAX_ADDED_REFS) {
      state.set(uri, 'limit');
      omitted.set(uri, 'limit');
      return;
    }
    added += 1;
    grant(uri, false);
  };
  const claim = (id: string | null | undefined) => {
    if (!id) return;
    for (const uri of byId.claim.get(id) ?? []) visit(uri);
    for (const uri of byId.evidenceForClaim.get(id) ?? []) visit(uri);
  };
  const challenges = (type: ChallengeRecord['targetRef']['type'], id: string) => {
    for (const uri of byId.openChallengesFor.get(`${type}:${id}`) ?? []) visit(uri);
  };
  const followClaim = (item: ClaimRecord) => {
    challenges('claim', item.claimId);
    visit(byId.worldState.get(item.worldStateId));
    if (item.experimentId) visit(byId.experiment.get(item.experimentId), true);
    for (const id of item.evidenceIds ?? []) visit(byId.evidence.get(id));
    for (const source of item.compactProvenance ?? []) claim(source.sourceClaimId);
    for (const uri of byId.evidenceForClaim.get(item.claimId) ?? []) visit(uri);
    for (const uri of byId.evidenceForWorldState.get(item.worldStateId) ?? []) visit(uri);
  };
  while (queue.length) {
    const { uri, required } = queue.shift()!;
    const node = nodes.get(uri);
    if (!node) {
      for (const listed of expand(uri)) visit(listed, required);
      continue;
    }
    switch (node.kind) {
      case 'claim':
        followClaim(node.record as ClaimRecord);
        break;
      case 'claim_set':
        (node.record as ClaimSet).items.forEach(followClaim);
        break;
      case 'evidence':
      case 'evidence_pack':
        for (const evidence of node.kind === 'evidence'
          ? [node.record as EvidenceRecord]
          : (node.record as EvidencePack).items) {
          challenges('evidence', evidence.evidenceId);
          visit(byId.worldState.get(evidence.worldStateId));
          for (const ref of evidence.artifactRefs) visit(ref.uri, required);
        }
        break;
      case 'experiment': {
        const experiment = node.record as ExperimentRecord;
        challenges('experiment', experiment.experimentId);
        claim(experiment.hypothesisClaimId);
        for (const id of experimentWorldStateIds(experiment)) {
          visit(byId.worldState.get(id), true);
          for (const evidence of byId.evidenceForWorldState.get(id) ?? []) visit(evidence, true);
        }
        for (const ref of Object.values(experiment.executionEvidence ?? {})) visit(ref.uri, true);
        for (const id of experiment.rollback.verifyEvidenceIds) visit(byId.evidence.get(id), true);
        break;
      }
      case 'challenge': {
        const target = (node.record as ChallengeRecord).targetRef;
        if (target.type === 'claim') claim(target.id);
        else if (target.type === 'evidence') visit(byId.evidence.get(target.id));
        else visit(byId.experiment.get(target.id), true);
        break;
      }
      case 'report': {
        const report = node.record as InvestigationReport;
        for (const id of report.claimIds) claim(id);
        for (const id of report.evidenceIds) visit(byId.evidence.get(id));
        for (const id of report.experimentIds) visit(byId.experiment.get(id), true);
        break;
      }
      default:
        break;
    }
  }
  return {
    refs: result,
    omitted: [...omitted].map(([uri, reason]) => ({ uri, reason })),
    missing: [...missing],
  };
}

/** The record kinds a closing check requires a reviewer to have read, plus the Challenges it may settle. */
const REVIEW_RECORD_KINDS = new Set(['experiment', 'claim', 'claim_set', 'evidence', 'evidence_pack', 'challenge']);

/** What a review reads first: the records it must read, and the raw lines the Claims among them cite. */
export interface ReviewMaterial {
  uris: string[];
  citations: ClaimCitation[];
}

/**
 * Of the granted refs, what an independent review must read for the closing check: the Experiments with their signed
 * execution receipts, the Claims and Evidence, and the open Challenges, in that order. Tool outputs and images the
 * records cite are left for the reviewer to read as needed; the closing check does not require them. The lines a Claim
 * cites come with it, each once.
 */
export function reviewRequiredMaterial(
  service: InvestigationArtifactService,
  ownerSessionId: string,
  granted: readonly string[],
): ReviewMaterial {
  const nodes = indexGraph(service, ownerSessionId).nodes;
  const grantedSet = new Set(granted);
  const records = granted.filter((uri) => REVIEW_RECORD_KINDS.has(nodes.get(uri)?.kind ?? ''));
  const rank = (uri: string) =>
    ['experiment', 'claim', 'claim_set', 'evidence', 'evidence_pack', 'challenge'].indexOf(nodes.get(uri)!.kind);
  const ordered: string[] = [];
  for (const uri of [...records].sort((a, b) => rank(a) - rank(b))) {
    ordered.push(uri);
    const node = nodes.get(uri)!;
    if (node.kind !== 'experiment') continue;
    for (const ref of Object.values((node.record as ExperimentRecord).executionEvidence ?? {}))
      if (grantedSet.has(ref.uri) && !ordered.includes(ref.uri)) ordered.push(ref.uri);
  }
  const citations = new Map<string, ClaimCitation>();
  for (const uri of ordered) {
    const node = nodes.get(uri);
    if (node?.kind !== 'claim' && node?.kind !== 'claim_set') continue;
    for (const claim of claimsOf(node.kind, node.record as InvestigationRecord))
      for (const citation of claim.citations ?? []) citations.set(citationLabel(citation), citation);
  }
  return { uris: ordered, citations: [...citations.values()] };
}
