import { getElectronApi } from './getElectronApi';

function settingsApi() {
  const value = getElectronApi();
  if (!value) throw new Error('Application bridge is unavailable.');
  return value.settings;
}

/** The row ids that have a stored key; the keys themselves never reach the renderer. */
export const listWebSearchKeyIds = () => settingsApi().webSearchKeys();
export const saveWebSearchKey = (entryId: string, key: string | null) => settingsApi().setWebSearchKey(entryId, key);
export const checkWebSearchService = (entryId: string) => settingsApi().checkWebSearchService(entryId);
