/**
 * MCP 工具延迟划分的纯函数测试：内置工具从首个请求起全部发送，只有 mcp__* 延迟。
 */
import { describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_TOOL_IDS } from '@shared/constants/agentToolTokens';
import {
  MCP_TOOL_NAME_PREFIX,
  deferredToolFacts,
  extractDeferredToolNamesFromToolSearchDetails,
  isMcpPrefixedToolName,
  partitionDeferredTools,
  preactivateRequiredTools,
} from './deferredTools';

describe('isMcpPrefixedToolName', () => {
  it('matches MCPManager mcp__ prefix', () => {
    expect(MCP_TOOL_NAME_PREFIX).toBe('mcp__');
    expect(isMcpPrefixedToolName('mcp__filesystem__read')).toBe(true);
    expect(isMcpPrefixedToolName('read_file')).toBe(false);
    expect(isMcpPrefixedToolName('mcp.')).toBe(false);
  });
});

describe('preactivateRequiredTools', () => {
  it('activates the MCP tools an approved handoff requires, and only those it can reach', () => {
    const activated = new Set<string>(['mcp__fs__read']);
    preactivateRequiredTools(
      [{ name: 'mcp__fs__read' }, { name: 'mcp__fs__list' }, { name: 'task_list' }],
      activated,
      ['mcp__fs__list', 'mcp__other__tool', 'task_list'],
    );
    expect([...activated]).toEqual(['mcp__fs__read', 'mcp__fs__list']);
  });
});

describe('partitionDeferredTools', () => {
  const defs = [
    { name: 'read_file' },
    { name: 'tool_search' },
    { name: 'mcp__fs__list' },
    { name: 'mcp__fs__read' },
    { name: 'delete_file' },
    { name: 'task_create' },
  ];

  it('sends every builtin tool and defers every MCP tool when none is activated', () => {
    const { injected, deferred } = partitionDeferredTools(defs, new Set());
    expect(injected.map((d) => d.name)).toEqual(['read_file', 'tool_search', 'delete_file', 'task_create']);
    expect(deferred.map((d) => d.name)).toEqual(['mcp__fs__list', 'mcp__fs__read']);
  });

  it('never defers a builtin tool', () => {
    const builtin = BUILTIN_AGENT_TOOL_IDS.map((name) => ({ name }));
    const { injected, deferred } = partitionDeferredTools(builtin, new Set());
    expect(deferred).toEqual([]);
    expect(injected).toEqual(builtin);
  });

  it('appends activated MCP tools after the builtin tools in activation order', () => {
    const activated = new Set<string>(['mcp__fs__read', 'mcp__fs__list']);
    const { injected, deferred } = partitionDeferredTools(defs, activated);
    expect(injected.map((d) => d.name)).toEqual([
      'read_file',
      'tool_search',
      'delete_file',
      'task_create',
      'mcp__fs__read',
      'mcp__fs__list',
    ]);
    expect(deferred).toEqual([]);
  });

  it('ignores activated names that are not available', () => {
    const { injected } = partitionDeferredTools(defs, new Set(['mcp__other__tool']));
    expect(injected.map((d) => d.name)).toEqual(['read_file', 'tool_search', 'delete_file', 'task_create']);
  });
});

describe('deferredToolFacts', () => {
  it('records each deferred MCP schema by name and size', () => {
    const definition = { name: 'mcp__fs__list', description: 'List.', parameters: {} };
    expect(deferredToolFacts([definition])).toEqual([
      { name: 'mcp__fs__list', source: 'mcp', chars: JSON.stringify(definition).length },
    ]);
  });
});

describe('extractDeferredToolNamesFromToolSearchDetails', () => {
  it('returns the MCP names among tool_search matches', () => {
    expect(
      extractDeferredToolNamesFromToolSearchDetails({
        total: 4,
        matches: [{ name: 'read_file' }, { name: 'mcp__server__tool' }, { name: 'memory_write' }, { name: 'shell' }],
      }),
    ).toEqual(['mcp__server__tool']);
  });

  it('returns empty for malformed details', () => {
    expect(extractDeferredToolNamesFromToolSearchDetails(null)).toEqual([]);
    expect(extractDeferredToolNamesFromToolSearchDetails({})).toEqual([]);
    expect(extractDeferredToolNamesFromToolSearchDetails({ matches: 'x' })).toEqual([]);
  });
});
