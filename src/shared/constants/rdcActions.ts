export const RDC_ACTIONS = [
  'enumerate',
  'doctor',
  'version',
  'capture_select',
  'capture_restore',
  'capture_recover',
  'preview_status',
] as const;

export type RdcAction = (typeof RDC_ACTIONS)[number];
