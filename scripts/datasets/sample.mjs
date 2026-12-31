/** The parts of a traced session the exports, labels and deduplication read. */
export const providerIdsOf = (record) => [
  ...new Set([
    ...record.turns.map((turn) => turn.executionIdentity.providerId),
    ...record.ledger.map((line) => line.providerId),
  ]),
];

/** The report's claims, or every ready claim when there is no report; rejected ones are not conclusions. */
export function finalClaimsOf(trace) {
  const reported = trace.report ? new Set(trace.report.claimIds) : null;
  return trace.claims.filter(
    ({ claim }) => (!reported || reported.has(claim.claimId)) && claim.decision?.verdict !== 'reject',
  );
}
