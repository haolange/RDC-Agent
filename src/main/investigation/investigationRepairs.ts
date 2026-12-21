import {
  collectRetiredRecordDependents,
  collectSupersededWorldStateDependents,
  upsertIndexEntry,
  withPendingInvestigationMutations,
  type InvestigationMutationReader,
} from './investigationArtifactMutations';
import { serializeInvestigationJson } from './investigationHash';
import {
  collectRecordKeys,
  graphEntries,
  INDEX_URI,
  recordKeyToken,
  type InvestigationIndexDocument,
  type InvestigationIndexEntry,
} from './investigationRecordKeys';
import type { InvestigationArtifactManifest } from '@shared/types/renderdocInvestigation';
import type { InvestigationTxnMutation } from './investigationTxn';

const indexMutation = (index: InvestigationIndexDocument): InvestigationTxnMutation => ({
  uri: INDEX_URI,
  text: serializeInvestigationJson(index),
  role: 'index',
});

/** Whether an index holds a superseded version whose dependents a repair may have to retire. */
export const mayNeedRepair = (index: InvestigationIndexDocument): boolean =>
  index.artifacts.some(
    (entry) =>
      entry.status === 'superseded' &&
      ['world_state', 'claim', 'claim_set', 'evidence', 'evidence_pack'].includes(entry.kind),
  );

/** The writes that retire what still rests on a superseded record no current version replaces; none when all is in order. */
export function supersededDependentRepairs(
  stored: InvestigationMutationReader,
  current: InvestigationIndexDocument,
): InvestigationTxnMutation[] {
  let index = current;
  const currentWorldStateIds = new Set(
    index.artifacts
      .filter((entry) => entry.kind === 'world_state' && entry.status !== 'superseded')
      .map((entry) => entry.recordKey),
  );
  const orphanedIds = new Set(
    index.artifacts
      .filter(
        (entry) =>
          entry.kind === 'world_state' && entry.status === 'superseded' && !currentWorldStateIds.has(entry.recordKey),
      )
      .map((entry) => entry.recordKey),
  );
  const mutations: InvestigationTxnMutation[] = [];
  const reader = withPendingInvestigationMutations(stored, mutations);
  for (const worldStateId of orphanedIds) {
    const stale = collectSupersededWorldStateDependents(reader, worldStateId, index);
    mutations.push(...stale.mutations);
    index = stale.index;
  }
  const graph = graphEntries(index.artifacts);
  const currentRecordKeys = new Set(
    graph
      .filter((entry) => entry.status !== 'superseded')
      .flatMap((entry) => collectRecordKeys(entry.kind, reader.readRecordBody(entry)).map(recordKeyToken)),
  );
  const retiredRecordKeys = new Set(
    graph
      .filter((entry) => entry.status === 'superseded')
      .flatMap((entry) =>
        collectRecordKeys(entry.kind, reader.readRecordBody(entry))
          .filter(
            (key) => (key.space === 'claim' || key.space === 'evidence') && !currentRecordKeys.has(recordKeyToken(key)),
          )
          .map(recordKeyToken),
      ),
  );
  const staleDependents = collectRetiredRecordDependents(reader, retiredRecordKeys, index);
  mutations.push(...staleDependents.mutations);
  index = staleDependents.index;
  return mutations.length ? [...mutations, indexMutation(index)] : [];
}

/** The writes that mark a ready record stale because a source it names is no longer the one it was made ready with. */
export function staleReadyRepair(
  index: InvestigationIndexDocument,
  entry: InvestigationIndexEntry,
  manifest: InvestigationArtifactManifest,
): InvestigationTxnMutation[] {
  return [
    { uri: entry.manifestUri, text: serializeInvestigationJson({ ...manifest, status: 'stale' }), role: 'stale' },
    indexMutation(upsertIndexEntry(index, { ...entry, status: 'stale' })),
  ];
}
