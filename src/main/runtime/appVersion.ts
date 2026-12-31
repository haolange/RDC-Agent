import { app } from 'electron';

/** The running application's version as a record field; absent outside an Electron main process. */
export function runningAppVersion(): { appVersion?: string } {
  // Widened: unit tests and scripts load this module where Electron provides no `app`.
  const electron = app as Partial<typeof app> | undefined;
  const version = electron?.getVersion?.();
  return version ? { appVersion: version } : {};
}
