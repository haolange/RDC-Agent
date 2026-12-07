import { getElectronApi } from './getElectronApi';

function api() {
  const value = getElectronApi();
  if (!value) throw new Error('Application bridge is unavailable.');
  return value;
}
export const readPerformanceDiagnostics = () => api().appShell.getPerformanceDiagnostics();
