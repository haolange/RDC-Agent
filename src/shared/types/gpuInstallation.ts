import type { GpuCliInvokerSettings } from './settings';

export interface GpuInstallationCandidate {
  root: string;
  source: 'configured' | 'default';
  problem?: string;
}

export interface GpuInstallationRequest {
  root: string;
  noProgressTimeoutMs: GpuCliInvokerSettings['noProgressTimeoutMs'];
  env: GpuCliInvokerSettings['env'];
}
