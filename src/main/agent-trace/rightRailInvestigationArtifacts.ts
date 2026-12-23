import {
  INVESTIGATION_MISSIONS,
  bareInvestigationHash,
  type ArtifactSourceRef,
  type InvestigationArtifactManifest,
  type InvestigationMission,
  type InvestigationRecord,
  type InvestigationRecordType,
} from '@shared/types/renderdocInvestigation';
import { formatInvestigationContentHash, hashesEqual, sha256Hex } from '../investigation/investigationHash';
import { investigationArtifactService } from '../investigation/InvestigationArtifactService';
import {
  collectSupersedeChain,
  graphEntries,
  type InvestigationIndexEntry,
} from '../investigation/investigationRecordKeys';
import { isRecordUnreadable } from '../investigation/reportResolution';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type {
  InvestigationArtifactRow,
  InvestigationArtifactsPanelViewModel,
  InvestigationListCursor,
  InvestigationListPage,
} from '@shared/types/trace';

const PAGE_SIZE = 50;

const knownMission = (value: string | undefined): InvestigationMission | 'unknown' =>
  value && (INVESTIGATION_MISSIONS as readonly string[]).includes(value) ? (value as InvestigationMission) : 'unknown';

/** What the rail reads of a session's records. */
export interface InvestigationArtifactsView {
  projection(): { artifacts: InvestigationIndexEntry[]; storeDegraded: boolean };
  manifests(): Map<string, InvestigationArtifactManifest | null>;
  record(artifactId: string, expectedHash: string): { record: InvestigationRecord };
}

export interface InvestigationArtifactsSource {
  snapshot(sessionId: string): Promise<InvestigationArtifactsView>;
}

const emptyArtifacts = (storeDegraded = false): InvestigationArtifactsPanelViewModel => ({
  rows: [],
  totalCount: 0,
  storeDegraded,
});

const hashShort = (value: string): string => {
  const bare = bareInvestigationHash(value);
  return bare ? `sha256:${bare.slice(0, 12)}` : '';
};

const collectSuperseded = (entries: InvestigationIndexEntry[]): Set<string> => {
  const superseded = new Set<string>();
  for (const entry of entries) {
    if (entry.status === 'superseded') superseded.add(entry.artifactId);
    if (entry.supersedes) {
      for (const id of collectSupersedeChain(entries, entry.supersedes)) superseded.add(id);
    }
  }
  return superseded;
};

const toRow = (
  entry: InvestigationIndexEntry,
  manifest: InvestigationArtifactManifest | null,
): InvestigationArtifactRow => {
  const mission = knownMission(manifest?.mission);
  const contentHash = formatInvestigationContentHash(manifest?.contentHash || entry.contentHash);
  const degraded = !manifest || mission === 'unknown' || !hashesEqual(manifest.contentHash, entry.contentHash);
  return {
    artifactId: entry.artifactId,
    kind: entry.kind,
    recordType: (manifest?.recordType ?? entry.recordType) as InvestigationRecordType,
    status: entry.status,
    mission,
    title: degraded ? '' : manifest.title,
    createdAt: entry.createdAt,
    contentHash,
    contentHashShort: hashShort(contentHash),
    sourceRefCount: manifest?.sourceRefs.length ?? 0,
    worldStateId: manifest?.worldStateId,
    degraded,
  };
};

function artifactPage(
  entries: InvestigationIndexEntry[],
  manifests: Map<string, InvestigationArtifactManifest | null>,
  cursor?: InvestigationListCursor,
): InvestigationListPage {
  const superseded = collectSuperseded(entries);
  const visible = entries
    .filter((entry) => !superseded.has(entry.artifactId))
    .sort((left, right) => {
      const time = left.createdAt.localeCompare(right.createdAt);
      return time !== 0 ? -time : right.artifactId.localeCompare(left.artifactId);
    });
  const remaining = cursor
    ? visible.filter(
        (entry) =>
          entry.createdAt < cursor.createdAt ||
          (entry.createdAt === cursor.createdAt && entry.artifactId.localeCompare(cursor.artifactId) < 0),
      )
    : visible;
  const page = remaining.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    rows: page.map((entry) => toRow(entry, manifests.get(entry.artifactId) ?? null)),
    totalCount: visible.length,
    ...(last && remaining.length > PAGE_SIZE
      ? { nextCursor: { createdAt: last.createdAt, artifactId: last.artifactId } }
      : {}),
    storeDegraded: false,
  };
}

export async function listInvestigationArtifacts(
  sessionId: string,
  cursor?: InvestigationListCursor,
  source: InvestigationArtifactsSource = investigationArtifactService,
): Promise<InvestigationListPage> {
  try {
    const snapshot = await source.snapshot(sessionId);
    const { artifacts, storeDegraded } = snapshot.projection();
    return storeDegraded ? emptyArtifacts(true) : artifactPage(artifacts, snapshot.manifests(), cursor);
  } catch {
    return emptyArtifacts(true);
  }
}

/** A ready visual report declares its target among its verified manifest sources. Read its body only to disambiguate. */
function boundReportSource(
  snapshot: InvestigationArtifactsView,
  entry: InvestigationIndexEntry,
  candidates: ArtifactSourceRef[],
): ArtifactSourceRef | undefined {
  if (candidates.length < 2) return candidates[0];
  try {
    const { record } = snapshot.record(entry.artifactId, entry.contentHash);
    const { artifactId, expectedHash } = (record as VisualReportRecord).report;
    return candidates.find((ref) => ref.artifactId === artifactId && hashesEqual(ref.expectedHash, expectedHash));
  } catch (error) {
    if (!isRecordUnreadable(error)) throw error;
    return undefined;
  }
}

function investigationSurfaceRevisions(
  snapshot: InvestigationArtifactsView,
  entries: InvestigationIndexEntry[],
  manifests: Map<string, InvestigationArtifactManifest | null>,
): NonNullable<InvestigationArtifactsPanelViewModel['surfaceRevisions']> {
  const graph = graphEntries(entries).map((entry) => {
    const manifest = manifests.get(entry.artifactId);
    return [
      entry.artifactId,
      entry.kind,
      entry.recordKey,
      entry.status,
      entry.contentHash,
      manifest?.contentHash ?? null,
    ];
  });
  const reports = new Map(entries.filter((entry) => entry.kind === 'report').map((entry) => [entry.artifactId, entry]));
  const visualsByReport = new Map<string, Array<[string, string]>>();
  for (const entry of entries) {
    if (entry.kind !== 'visual_report' || entry.status !== 'ready') continue;
    const manifest = manifests.get(entry.artifactId);
    if (!manifest || !hashesEqual(manifest.contentHash, entry.contentHash)) continue;
    const candidates = manifest.sourceRefs.filter((ref) => {
      const report = reports.get(ref.artifactId);
      return report && hashesEqual(report.contentHash, ref.expectedHash);
    });
    const bound = boundReportSource(snapshot, entry, candidates);
    if (!bound) continue;
    const version = `${bound.artifactId}#${bareInvestigationHash(bound.expectedHash)}`;
    const visualVersion: [string, string] = [entry.artifactId, entry.contentHash];
    const visuals = visualsByReport.get(version);
    if (visuals) visuals.push(visualVersion);
    else visualsByReport.set(version, [visualVersion]);
  }
  return {
    graph: sha256Hex(JSON.stringify(graph)),
    visualByReportVersion: Object.fromEntries(
      Array.from(visualsByReport, ([version, visuals]) => [version, sha256Hex(JSON.stringify(visuals))]),
    ),
  };
}

export async function mapRightRailInvestigationArtifacts(
  sessionId: string,
  source: InvestigationArtifactsSource = investigationArtifactService,
): Promise<InvestigationArtifactsPanelViewModel> {
  try {
    const snapshot = await source.snapshot(sessionId);
    const { artifacts, storeDegraded } = snapshot.projection();
    if (storeDegraded) return emptyArtifacts(true);
    const manifests = snapshot.manifests();
    const page = artifactPage(artifacts, manifests);
    return {
      rows: page.rows.slice(0, 5),
      totalCount: page.totalCount,
      storeDegraded: false,
      surfaceRevisions: investigationSurfaceRevisions(snapshot, artifacts, manifests),
    };
  } catch {
    return emptyArtifacts(true);
  }
}
