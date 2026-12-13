import { ipcMain } from 'electron';
import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import {
  effectiveWebSearchServices,
  webSearchSecretRef,
  WEB_SEARCH_ENTRY_ID,
} from '@shared/web-search/webSearchSettings';
import { secretStorageService } from '../settings/settings-core/SecretStorageService';
import { settingsService } from '../settings/settings-core/SettingsService';
import {
  clearSearchPassOver,
  describeAttempt,
  runSearchChain,
} from '../agent-runtime/tools/primitives/webSearch/searchChain';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import { EmptyArgsSchema } from './validation/commonIpcSchemas';
import type { WebSearchServiceEntry, WebSearchSettings } from '@shared/types/settings';
import type { WebSearchCheckResult } from '@shared/types/electron';
import type { IpcChannelTable } from './invokeRegistry';

/**
 * The web search list's keys and checks. A key goes into secret storage under its row and never comes back out to
 * the renderer, which only learns which rows hold one; storing fails closed when the system cannot encrypt it.
 */
const CHECK_QUERY = 'Vulkan RelaxedPrecision shader precision';

const entryId = z.string().regex(WEB_SEARCH_ENTRY_ID);
const SetKeyArgsSchema = z.tuple([entryId, z.string().trim().min(1).max(512).nullable()]);
const CheckArgsSchema = z.tuple([entryId]);

function rowOf(id: string): WebSearchServiceEntry {
  const row = effectiveWebSearchServices(settingsService.snapshot().user.tooling.webSearch).find(
    (entry) => entry.id === id,
  );
  if (!row) throw new AppError('IPC_VALIDATION_ERROR', `no web search row "${id}" in Settings.`);
  return row;
}

/** Rows removed from the list take their keys with them. */
export function dropRemovedWebSearchKeys(before: WebSearchSettings | undefined, after: WebSearchSettings | undefined) {
  const kept = new Set(effectiveWebSearchServices(after).map((entry) => entry.id));
  for (const entry of effectiveWebSearchServices(before)) {
    if (!kept.has(entry.id)) secretStorageService.deleteSecret(webSearchSecretRef(entry.id));
  }
}

function webSearchSettingsChannels(): IpcChannelTable {
  return {
    'settings:webSearchKeys': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'settings:webSearchKeys', maxBytes: 1024 });
      return effectiveWebSearchServices(settingsService.snapshot().user.tooling.webSearch)
        .filter((entry) => secretStorageService.hasSecretRecord(webSearchSecretRef(entry.id)))
        .map((entry) => entry.id);
    },
    'settings:setWebSearchKey': async (_event, ...rawArgs: unknown[]) => {
      const [id, key] = parseIpcArgs(SetKeyArgsSchema, rawArgs, { label: 'settings:setWebSearchKey', maxBytes: 4096 });
      rowOf(id);
      if (key === null) secretStorageService.deleteSecret(webSearchSecretRef(id));
      else secretStorageService.setSecret(webSearchSecretRef(id), key);
      clearSearchPassOver(id);
      return { hasKey: key !== null };
    },
    'settings:checkWebSearchService': async (_event, ...rawArgs: unknown[]): Promise<WebSearchCheckResult> => {
      const [id] = parseIpcArgs(CheckArgsSchema, rawArgs, { label: 'settings:checkWebSearchService', maxBytes: 1024 });
      const row = rowOf(id);
      clearSearchPassOver(id);
      let key: string | null;
      try {
        key = secretStorageService.getSecret(webSearchSecretRef(id)) || null;
      } catch (error) {
        return {
          outcome: 'key_missing',
          detail: error instanceof Error ? error.message : String(error),
          resultCount: 0,
        };
      }
      const chain = await runSearchChain(CHECK_QUERY, [{ ...row, key }]);
      clearSearchPassOver(id);
      const [attempt] = chain.attempts;
      return {
        outcome: attempt?.outcome ?? 'unavailable',
        ...(attempt && attempt.outcome !== 'answered' ? { detail: describeAttempt(attempt) } : {}),
        resultCount: chain.results.length,
      };
    },
  };
}

export function registerWebSearchSettingsHandlers(): void {
  for (const [channel, handler] of Object.entries(webSearchSettingsChannels())) ipcMain.handle(channel, handler);
}
