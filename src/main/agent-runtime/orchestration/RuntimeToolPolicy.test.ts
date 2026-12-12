import fs from 'fs';
import path from 'path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { CANONICAL_TOOL_TOKEN_EXPANSIONS, REJECTED_TOOL_TOKENS } from '@shared/constants/agentToolTokens';
import {
  combineActiveSkillAllowlists,
  diagnoseManifestToolTokens,
  expandCanonicalToolToken,
  intersectSkillAllowedTools,
  isToolAllowedByFrozenAllowlist,
  resolveAgentToolAllowlistFromDefinition,
} from './RuntimeToolPolicy';

const DEBUGGER_LOOP_SKILLS = [
  'renderdoc-execution',
  'debugger-causal-method',
  'skeptic-review',
  'capture-facts',
  'pixel-forensics',
  'report-composition',
  'capture-preflight',
  'rdc-tool-shell',
  'artifact-provenance',
  'pass-graph-analysis',
  'shader-ir-analysis',
  'resource-versioning',
  'cross-capture-alignment',
  'optimization-experiment',
] as const;

function readSkillAllowedTools(skillId: string): string[] {
  const sourcePath = path.resolve(__dirname, '../../../../resources/agent-runtime/skills', skillId, 'SKILL.md');
  const raw = fs.readFileSync(sourcePath, 'utf8').replace(/^\uFEFF/u, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
  const frontmatter = match ? (YAML.parse(match[1]) as Record<string, unknown>) : {};
  return Array.isArray(frontmatter['allowed-tools'])
    ? frontmatter['allowed-tools'].filter((entry): entry is string => typeof entry === 'string')
    : [];
}

describe('RuntimeToolPolicy tool tokens', () => {
  it('expands knowledge token to the five deferred Knowledge tools', () => {
    expect(expandCanonicalToolToken('knowledge')).toEqual([
      'knowledge_browse',
      'knowledge_search',
      'knowledge_read',
      'knowledge_compile',
      'knowledge_candidate_create',
    ]);
    expect(CANONICAL_TOOL_TOKEN_EXPANSIONS.knowledge).toHaveLength(5);
  });

  it('expands task token to include task_stop', () => {
    const expanded = expandCanonicalToolToken('task');
    expect(expanded).toContain('task_stop');
    expect(CANONICAL_TOOL_TOKEN_EXPANSIONS.task).toEqual(
      expect.arrayContaining(['task_create', 'task_update', 'task_get', 'task_list', 'task_stop']),
    );
  });

  it('fail-closes an empty tools list and honors declared tokens only', () => {
    expect(() => resolveAgentToolAllowlistFromDefinition('general', [])).toThrow(/AGENT_TOOLS_EMPTY/);
    const general = resolveAgentToolAllowlistFromDefinition('general', ['task', 'write']);
    expect(isToolAllowedByFrozenAllowlist('task_create', 'general', general)).toBe(true);
    expect(isToolAllowedByFrozenAllowlist('write_file', 'general', general)).toBe(true);
    expect(isToolAllowedByFrozenAllowlist('output_register', 'general', general)).toBe(true);
    const mission = resolveAgentToolAllowlistFromDefinition('debugger', ['read', 'task'], 'read-only');
    expect(isToolAllowedByFrozenAllowlist('task_create', 'debugger', mission)).toBe(true);
    expect(isToolAllowedByFrozenAllowlist('write_file', 'debugger', mission)).toBe(false);
    expect(isToolAllowedByFrozenAllowlist('output_register', 'debugger', mission)).toBe(false);
  });

  it('expands Mission allowlists without shell, interpreter, or output_register', () => {
    const expanded = resolveAgentToolAllowlistFromDefinition(
      'debugger',
      ['read', 'search', 'web', 'shell', 'interpreter', 'task', 'output', 'runtimeContext', 'rdc_probe'],
      'read-only',
    );
    expect(expanded).toEqual(
      expect.arrayContaining(['read_file', 'task_create', 'task_stop', 'runtime_context', 'rdc_probe']),
    );
    expect(expanded).not.toContain('shell');
    expect(expanded).not.toContain('code_interpreter');
    expect(expanded).not.toContain('output_register');
    expect(isToolAllowedByFrozenAllowlist('shell', 'debugger', expanded)).toBe(false);
    expect(isToolAllowedByFrozenAllowlist('code_interpreter', 'optimizer', expanded)).toBe(false);
  });

  it('diagnoses rejected todo and search_codebase tokens', () => {
    const diagnostics = diagnoseManifestToolTokens(['todo', 'search_codebase', 'bash', 'task']);
    expect(diagnostics.map((entry) => entry.token).sort()).toEqual(['bash', 'search_codebase', 'todo']);
    expect(REJECTED_TOOL_TOKENS.todo).toMatch(/task/);
    expect(REJECTED_TOOL_TOKENS.search_codebase).toMatch(/removed/);
    expect(REJECTED_TOOL_TOKENS.bash).toMatch(/shell/);
  });

  it('rejects handoff and agent tokens without mapping them to a live tool', () => {
    const diagnostics = diagnoseManifestToolTokens(['handoff', 'agent', 'agent_handoff', 'subagent']);
    expect(diagnostics.map((entry) => entry.token).sort()).toEqual(['agent', 'agent_handoff', 'handoff']);
    expect(expandCanonicalToolToken('handoff')).toEqual(['handoff']);
    expect(expandCanonicalToolToken('agent')).toEqual(['agent']);
  });
});

describe('intersectSkillAllowedTools', () => {
  const runtime = ['read_file', 'grep', 'glob', 'shell', 'edit_file', 'mcp__*', 'tool_search', 'ask_user'];

  it('empty declaration keeps the runtime allowlist unchanged', () => {
    expect(intersectSkillAllowedTools(runtime, [])).toEqual(runtime);
  });

  it('narrows the runtime allowlist to declared tools plus meta exemptions', () => {
    const result = intersectSkillAllowedTools(runtime, ['read', 'search']);
    expect(result).toEqual(expect.arrayContaining(['read_file', 'grep', 'glob']));
    // 元工具豁免保留。
    expect(result).toEqual(expect.arrayContaining(['tool_search', 'ask_user']));
    // 未声明的可变工具被收窄掉。
    expect(result).not.toContain('shell');
    expect(result).not.toContain('edit_file');
  });

  it('never expands beyond the runtime allowlist', () => {
    const result = intersectSkillAllowedTools(['read_file', 'grep'], ['shell', 'write', 'read']);
    expect(result).toContain('read_file');
    expect(result).not.toContain('shell');
    expect(result).not.toContain('write_file');
  });

  it('keeps concrete mcp tools covered by a runtime mcp__* pattern', () => {
    const result = intersectSkillAllowedTools(runtime, ['mcp__renderdoc__inspect']);
    expect(result).toContain('mcp__renderdoc__inspect');
    expect(result).not.toContain('shell');
  });
});

describe('combineActiveSkillAllowlists', () => {
  const runtime = ['read_file', 'grep', 'glob', 'shell', 'edit_file', 'tool_search', 'ask_user', 'skill_read'];

  it('returns null when no skill declares a non-empty allowlist', () => {
    expect(combineActiveSkillAllowlists(runtime, [[], []])).toBeNull();
  });

  it('intersects multiple skill allowlists with the runtime allowlist', () => {
    const combined = combineActiveSkillAllowlists(runtime, [
      ['read', 'search'],
      ['read_file', 'shell'],
    ]);
    expect(combined).not.toBeNull();
    expect(combined).toEqual(expect.arrayContaining(['read_file', 'tool_search', 'ask_user']));
    expect(combined).not.toContain('grep');
    expect(combined).not.toContain('shell');
    expect(combined).not.toContain('edit_file');
  });

  it('ignores empty skill declarations while intersecting the rest', () => {
    const combined = combineActiveSkillAllowlists(runtime, [[], ['read'], ['read_file', 'grep']]);
    expect(combined).toContain('read_file');
    expect(combined).not.toContain('grep');
  });

  it('keeps execution methods unrestricted and independently freezes review capabilities', () => {
    const runtime = [
      'task_create',
      'task_update',
      'task_get',
      'task_list',
      'subagent',
      'investigation_read',
      'investigation_write',
      'investigation_list',
      'artifact_read',
      'runtime_context',
      'rdc_probe',
      'read_file',
      'read_image',
      'ask_user',
      'knowledge_browse',
      'knowledge_search',
      'knowledge_read',
      'skill_read',
      'tool_search',
    ];
    const skillLists = DEBUGGER_LOOP_SKILLS.filter((id) => id !== 'skeptic-review').map((skillId) =>
      readSkillAllowedTools(skillId),
    );
    expect(skillLists.every((list) => list.length === 0)).toBe(true);
    const combined = combineActiveSkillAllowlists(runtime, skillLists);
    expect(combined).toBeNull(); // no skill restriction: profile remains authoritative
    expect(runtime).toEqual(expect.arrayContaining(['subagent', 'task_create']));
    expect(runtime).not.toContain('shell');
    const review = combineActiveSkillAllowlists(runtime, [readSkillAllowedTools('skeptic-review')]);
    expect(review).toContain('artifact_read');
    expect(review).not.toContain('rdc_probe');
    expect(review).not.toContain('subagent');
  });

  it('never narrows away the tools that close the turn and track its Tasks, but still narrows subagent', () => {
    const runtime = [
      'read_file',
      'grep',
      'turn_complete',
      'task_create',
      'task_update',
      'task_get',
      'task_list',
      'task_stop',
      'subagent_report',
      'subagent',
    ];
    const narrowed = combineActiveSkillAllowlists(runtime, [['read_file']])!;
    expect(narrowed).toEqual(
      expect.arrayContaining(['read_file', 'turn_complete', 'task_update', 'task_stop', 'subagent_report']),
    );
    expect(narrowed).not.toContain('grep');
    expect(narrowed).not.toContain('subagent');
  });
});
