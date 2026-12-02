#!/usr/bin/env node
import {
  defaultRepoRoot,
  isDirectInvocation,
  printForbiddenCheck,
  runForbiddenCheck,
} from './lib/forbiddenSourceRules.mjs';
import { assertBuiltinProfileContracts } from './builtin-profile-contracts.mjs';
import fs from 'node:fs';
import path from 'node:path';

const FORBIDDEN_RULES = [
  {
    id: 'investigation.forbidden.non-txn-write-chain',
    file: 'src/main/investigation',
    pattern: 'this\\.writeArtifact\\([\\s\\S]{0,400}this\\.writeArtifact\\(',
    probe: 'walk-pattern',
    note: 'sequential writeArtifact chains are forbidden; use investigationTxn',
  },
  {
    id: 'investigation.forbidden.service.direct-write',
    file: 'src/main/investigation/InvestigationArtifactService.ts',
    pattern: 'this\\.writeArtifact\\(|this\\.upsertIndex\\(',
    probe: 'source-pattern',
    note: 'service must not write artifacts outside investigationTxn',
  },
];

export function runInvestigationSystemCheck(overrides = {}) {
  const repoRoot = overrides.repoRoot || defaultRepoRoot();
  if (fs.existsSync(path.join(repoRoot, 'resources', 'agent-runtime', 'agents'))) {
    assertBuiltinProfileContracts(repoRoot);
  }
  // Hard-forbidden structures are shared with check:knowledge-system, which reports them once.
  return runForbiddenCheck({ name: 'investigation-system', repoRoot, rules: FORBIDDEN_RULES, hardForbids: false });
}

if (isDirectInvocation(import.meta.url)) {
  process.exit(printForbiddenCheck(runInvestigationSystemCheck()));
}
