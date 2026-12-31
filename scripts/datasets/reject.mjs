/** Why one session is left out. `reason` is counted in summaries and manifests; `detail` stays on this machine. */
export class Rejection extends Error {
  constructor(reason, detail = reason) {
    super(detail);
    this.name = 'Rejection';
    this.reason = reason;
  }
}
