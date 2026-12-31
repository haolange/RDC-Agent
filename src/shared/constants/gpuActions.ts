export const GPU_ACTIONS = [
  'enumerate',
  'doctor',
  'version',
  'capture_select',
  'capture_compare',
  'capture_restore',
  'capture_recover',
  'preview_status',
] as const;

export type GpuAction = (typeof GPU_ACTIONS)[number];
