#!/usr/bin/env node
/**
 * ESLint exemption ratchets (AGENTS.md §5). Three lint rules keep a list in eslint.config.mjs of production files still
 * exempt, each entry with its reason. A list only shrinks: an entry whose file is gone, falls outside the rule, or no
 * longer violates it fails the gate, so it leaves the list in the same change that cleaned the file.
 *
 * Each ratchet runs only its own rule, on the same files, ignores, parser and resolver as its lint block, without the
 * exemption.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import importPlugin from 'eslint-plugin-import';
import { ESLint } from 'eslint';
import {
  IMPORT_CYCLE_PENDING,
  SYNC_STORAGE_CALLERS,
  UNNECESSARY_CONDITION_PENDING,
  importCycleLint,
  productionCode,
  syncStorageRestrictions,
  typedLint,
} from '../eslint.config.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const syncStorageMessages = new Set(syncStorageRestrictions.map((restriction) => restriction.message));

const RATCHETS = [
  {
    name: 'unnecessary-condition',
    listName: 'UNNECESSARY_CONDITION_PENDING',
    list: UNNECESSARY_CONDITION_PENDING,
    rule: '@typescript-eslint/no-unnecessary-condition',
    clean: 'has no @typescript-eslint/no-unnecessary-condition violations',
    config: {
      files: typedLint.files,
      ignores: typedLint.ignores,
      languageOptions: {
        parser: tsParser,
        parserOptions: { ...typedLint.languageOptions.parserOptions, ecmaFeatures: { jsx: true } },
      },
      plugins: { '@typescript-eslint': tsPlugin },
      rules: typedLint.rules,
    },
    counts: () => true,
  },
  {
    name: 'sync-storage',
    listName: 'SYNC_STORAGE_CALLERS',
    list: SYNC_STORAGE_CALLERS,
    rule: 'no-restricted-syntax',
    clean: 'no longer writes synchronously',
    config: {
      files: ['src/main/**/*.ts', 'src/shared/**/*.ts', 'src/preload/**/*.ts'],
      ignores: [...productionCode.ignores, 'src/main/platform/**', 'src/preload/index.ts'],
      languageOptions: { parser: tsParser },
      rules: { 'no-restricted-syntax': ['error', ...syncStorageRestrictions] },
    },
    counts: (message) => syncStorageMessages.has(message.message),
  },
  {
    name: 'import-cycles',
    listName: 'IMPORT_CYCLE_PENDING',
    list: IMPORT_CYCLE_PENDING,
    rule: 'import/no-cycle',
    clean: 'is on no import cycle',
    config: {
      ...importCycleLint,
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
      },
      plugins: { import: importPlugin },
    },
    counts: () => true,
  },
];

/** One ratchet's failures and the number of violations its listed files still carry. */
async function checkRatchet(ratchet) {
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: true, overrideConfig: [ratchet.config] });
  const failures = [];
  const lintable = [];
  for (const [file, reason] of Object.entries(ratchet.list)) {
    if (typeof reason !== 'string' || !reason.trim()) failures.push(`${file} needs a reason in ${ratchet.listName}.`);
    if (!fs.existsSync(path.join(repoRoot, file))) {
      failures.push(`${file} no longer exists; remove it from ${ratchet.listName}.`);
      continue;
    }
    const config = await eslint.calculateConfigForFile(file);
    if (!config?.rules?.[ratchet.rule]) {
      failures.push(`${file} is not production code under ${ratchet.rule}; remove it from ${ratchet.listName}.`);
      continue;
    }
    lintable.push(file);
  }

  let violations = 0;
  for (const result of lintable.length > 0 ? await eslint.lintFiles(lintable) : []) {
    const file = path.relative(repoRoot, result.filePath).split(path.sep).join('/');
    const fatal = result.messages.find((message) => message.fatal);
    if (fatal) {
      failures.push(`${file}: ${fatal.message}`);
      continue;
    }
    const hits = result.messages.filter((message) => message.ruleId === ratchet.rule && ratchet.counts(message)).length;
    if (hits === 0) failures.push(`${file} ${ratchet.clean}; remove it from ${ratchet.listName}.`);
    violations += hits;
  }
  return { ratchet, failures, pending: lintable.length, violations };
}

const results = await Promise.all(RATCHETS.map(checkRatchet));
let failed = false;
for (const { ratchet, failures, pending, violations } of results) {
  for (const failure of failures) console.error(`[lint-ratchets:${ratchet.name}] ${failure}`);
  if (failures.length > 0) failed = true;
  else console.log(`[lint-ratchets:${ratchet.name}] OK (${pending} files pending with ${violations} violations)`);
}
if (failed) process.exit(1);
