#!/usr/bin/env node
/**
 * Synchronous storage write ratchet (AGENTS.md §5). Main, shared and preload production code lints with
 * `syncStorageRestrictions` (eslint.config.mjs): no sync atomic write, sync rename retry or sync directory fsync outside
 * the files in SYNC_STORAGE_CALLERS, each listed with the reason it must be durable before its next step. That list
 * only shrinks: an entry whose file is gone, falls outside the rule, or no longer writes synchronously fails the gate,
 * so it leaves the list in the same change that moved the file off the sync primitives.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import { ESLint } from 'eslint';
import { SYNC_STORAGE_CALLERS, productionCode, syncStorageRestrictions } from '../eslint.config.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULE = 'no-restricted-syntax';
const messages = new Set(syncStorageRestrictions.map((restriction) => restriction.message));

// Only the restriction under ratchet runs, on the same files and ignores as the lint block, without the exemption.
const eslint = new ESLint({
  cwd: repoRoot,
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ['src/main/**/*.ts', 'src/shared/**/*.ts', 'src/preload/**/*.ts'],
      ignores: [...productionCode.ignores, 'src/main/platform/**', 'src/preload/index.ts'],
      languageOptions: { parser: tsParser },
      rules: { [RULE]: ['error', ...syncStorageRestrictions] },
    },
  ],
});

const failures = [];
const lintable = [];
for (const [file, reason] of Object.entries(SYNC_STORAGE_CALLERS)) {
  if (typeof reason !== 'string' || !reason.trim()) failures.push(`${file} needs a reason in SYNC_STORAGE_CALLERS.`);
  if (!fs.existsSync(path.join(repoRoot, file))) {
    failures.push(`${file} no longer exists; remove it from SYNC_STORAGE_CALLERS.`);
    continue;
  }
  const config = await eslint.calculateConfigForFile(file);
  if (!config?.rules?.[RULE]) {
    failures.push(`${file} is not production code under the sync storage rule; remove it from SYNC_STORAGE_CALLERS.`);
    continue;
  }
  lintable.push(file);
}

let syncWrites = 0;
for (const result of lintable.length > 0 ? await eslint.lintFiles(lintable) : []) {
  const file = path.relative(repoRoot, result.filePath).split(path.sep).join('/');
  const fatal = result.messages.find((message) => message.fatal);
  if (fatal) {
    failures.push(`${file}: ${fatal.message}`);
    continue;
  }
  const hits = result.messages.filter((message) => message.ruleId === RULE && messages.has(message.message)).length;
  if (hits === 0) failures.push(`${file} no longer writes synchronously; remove it from SYNC_STORAGE_CALLERS.`);
  syncWrites += hits;
}

for (const failure of failures) console.error(`[sync-storage] ${failure}`);
if (failures.length > 0) process.exit(1);
console.log(`[sync-storage] OK (${lintable.length} files listed with ${syncWrites} synchronous writes)`);
