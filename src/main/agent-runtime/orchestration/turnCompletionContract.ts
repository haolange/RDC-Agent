import type { TurnCompletionDeclaration } from './TurnCoordinator';

export const TURN_RESULT_FIELDS = [
  'summary',
  'outputs',
  'counterevidence',
  'unresolved',
  'scope',
  'sideEffects',
  'recoveryState',
] as const satisfies readonly (keyof NonNullable<TurnCompletionDeclaration['result']>)[];

/** The same argument paths at discovery, delegation and correction. */
export const TURN_COMPLETION_SHAPE =
  'Use top-level disposition and, for supporting artifacts, evidenceRefs. A structured result is one nested object with all of: ' +
  TURN_RESULT_FIELDS.map((field) => `result.${field}`).join(', ') +
  '.';
