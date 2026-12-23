/**
 * MCP 工具的延迟加载划分。
 *
 * 内置工具在首个请求全部发送、回合内不变：工具列表位于请求最前面，中途增删会让整段 prompt cache 失效，
 * 也会让按请求前缀校验的 thinking 失效。只有 `mcp__*` 工具（数量由外部服务器决定）延迟：经 tool_search
 * 命中或在授权范围内直接调用时激活，按激活顺序追加在内置工具之后。
 */

import type { RequestCompositionFacts } from '@shared/types/rdcRuntime';

/** MCP 工具名前缀，与 MCPManager.buildPrefixedName / isMCPTool 一致。 */
export const MCP_TOOL_NAME_PREFIX = 'mcp__';

/** 判断工具名是否为 MCP 前缀工具，即唯一会延迟加载的工具。 */
export function isMcpPrefixedToolName(name: string): boolean {
  return name.startsWith(MCP_TOOL_NAME_PREFIX);
}

/**
 * Activate, before the first request, the MCP tools an approved handoff declares in `requiredToolIds`, so the
 * tool list is fixed from that request on. Role, Skill, and policy filtering happen before this function, so
 * preactivation never grants a filtered tool. The set belongs to DeferredToolActivationTracker, so later tool
 * rounds share it.
 */
export function preactivateRequiredTools(
  definitions: readonly { name: string }[],
  activatedNames: Set<string>,
  requiredToolIds: readonly string[],
): void {
  const available = new Set(definitions.map((definition) => definition.name));
  for (const name of requiredToolIds) {
    if (isMcpPrefixedToolName(name) && available.has(name)) activatedNames.add(name);
  }
}

/** The schemas a request leaves for discovery, as its context report records them: name, origin and size. */
export function deferredToolFacts(definitions: readonly { name: string }[]): RequestCompositionFacts['deferredTools'] {
  return definitions.map((definition) => ({
    name: definition.name,
    source: 'mcp',
    chars: JSON.stringify(definition).length,
  }));
}

export interface DeferredToolPartition<T> {
  /** 应注入 LLM 的定义：内置工具在前（原顺序），已激活的 MCP 工具按激活顺序追加在尾部。 */
  injected: T[];
  /** 仍延迟的 MCP 工具定义。 */
  deferred: T[];
}

/**
 * 将工具定义划分为「应注入 LLM」与「仍延迟」两类。
 *
 * @param definitions 策略过滤后的全部可用定义
 * @param activatedNames 已激活的 MCP 工具名集合（Set 迭代序 = 激活顺序）
 */
export function partitionDeferredTools<T extends { name: string }>(
  definitions: readonly T[],
  activatedNames: ReadonlySet<string>,
): DeferredToolPartition<T> {
  const injected: T[] = [];
  const deferred: T[] = [];
  const activatedAvailable = new Map<string, T>();

  for (const def of definitions) {
    if (!isMcpPrefixedToolName(def.name)) {
      injected.push(def);
    } else if (activatedNames.has(def.name)) {
      activatedAvailable.set(def.name, def);
    } else {
      deferred.push(def);
    }
  }

  // 激活工具按激活集合插入顺序追加，保持内置工具前缀稳定。
  for (const name of activatedNames) {
    const def = activatedAvailable.get(name);
    if (def) injected.push(def);
  }

  return { injected, deferred };
}

/**
 * 从 tool_search 的 details（ToolSearchPage）提取命中的 MCP 工具名。命中即视为激活候选。
 */
export function extractDeferredToolNamesFromToolSearchDetails(details: unknown): string[] {
  if (!details || typeof details !== 'object') {
    return [];
  }
  const matches = (details as { matches?: unknown }).matches;
  if (!Array.isArray(matches)) {
    return [];
  }
  const names: string[] = [];
  for (const match of matches) {
    if (!match || typeof match !== 'object') continue;
    const name = (match as { name?: unknown }).name;
    if (typeof name === 'string' && isMcpPrefixedToolName(name)) {
      names.push(name);
    }
  }
  return names;
}
