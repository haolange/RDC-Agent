import { getElectronApi } from './getElectronApi';
import type { GpuInstallationRequest } from '@shared/types/gpuInstallation';

function api() {
  const value = getElectronApi();
  if (!value) throw new Error('Application bridge is unavailable.');
  return value;
}
export const detectGpuInstallations = () => api().tool.detectInstallations();
export const selectGpuInstallation = () => api().selectDirectory();
export const resolveGpuInstallation = (request: GpuInstallationRequest) => api().tool.resolveInstallation(request);
export const validateGpuInstallation = (request: GpuInstallationRequest) => api().tool.verifyInstallation(request);
