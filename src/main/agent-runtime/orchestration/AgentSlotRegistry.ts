/**
 * AgentSlotRegistry — agentStates / agentConfigs / agentSlots 的单一登记处。
 *
 * Slot 是执行缓存，不跨 turn 持有 canonical history：
 *  - turn 开始：rehydrate(messagesFromDisk)
 *  - turn 结束：flush() 清空 in-memory messages（磁盘 conversation.jsonl 为权威）
 */

import { AGENT_ROLES } from '@shared/constants/agents';
import { nowIso } from '@shared/utils/id';
import { requireExecutionScopeId } from './executionScope';
import type { AgentRole } from '@shared/types/agent';
import type { LlmAgentRoute } from '@shared/types/settings';
import type { Agent } from '../agent/Agent';
import type { ContextManager } from '../agent/ContextManager';
import type { AgentMessage } from '../core/types';
import type { ContextUsageBreakdownEntry } from '@shared/types/session';
import type { LlmProviderId } from '@shared/types/settings';

/** 单个 AgentRole 在内部维护的运行态。 */
export interface AgentSlot {
  agent: Agent;
  contextManager: ContextManager;
  providerId: string;
  modelId: string;
  systemPrompt: string;
  /** 按全部可用工具名计算；激活集是 slot 内状态，不参与 signature。 */
  toolSignature: string;
  turnSignature: string;
  contextTokenLimit: number;
  /** 本 slot 已激活、可注入 prompt 的 deferred 工具名（mcp__* 与 extended builtin）。 */
  activatedDeferredTools: Set<string>;
  /** The request this slot last committed; the usage record of its response names it and reuses its composition. */
  requests: { last: CommittedSlotRequest | null };
}

/** A committed provider request: where its snapshot is stored and its context by category as sent. */
export interface CommittedSlotRequest {
  id: string;
  turnKey: string;
  breakdown: ContextUsageBreakdownEntry[];
}

export function agentSlotKey(sessionOrScopeId: string, agentId: AgentRole): string {
  const scope = requireExecutionScopeId(sessionOrScopeId);
  return `${scope}::${agentId}`;
}

export function agentStateKey(sessionOrScopeId: string, agentId: AgentRole): string {
  return agentSlotKey(sessionOrScopeId, agentId);
}

export class AgentSlotRegistry {
  private readonly agentStates = new Map<string, AgentState>();
  private readonly agentConfigs = new Map<AgentRole, AgentConfig>();
  private readonly agentSlots = new Map<string, AgentSlot>();
  private readonly quarantinedSlots = new Map<string, Promise<void>>();

  initializeDefaults(): void {
    for (const role of AGENT_ROLES) {
      this.agentConfigs.set(role, this.createDefaultAgentConfig(role));
    }
  }

  ensureAgentState(sessionOrScopeId: string, agentId: AgentRole): AgentState {
    const key = agentStateKey(sessionOrScopeId, agentId);
    const existing = this.agentStates.get(key);
    if (existing) return existing;
    const state: AgentState = {
      agentId,
      sessionId: requireExecutionScopeId(sessionOrScopeId),
      status: 'idle',
      lastActivity: nowIso(),
    };
    this.agentStates.set(key, state);
    return state;
  }

  getAgentState(sessionOrScopeId: string, agentId: AgentRole): AgentState | null {
    return this.agentStates.get(agentStateKey(sessionOrScopeId, agentId)) ?? null;
  }

  getAllAgentStates(): AgentState[] {
    return Array.from(this.agentStates.values());
  }

  /**
   * Drop execution-only AgentState for a session or ephemeral/subagent scope.
   * Durable history lives in Trace/Storage, not this registry.
   */
  purgeAgentStatesForScope(sessionOrScopeId: string): number {
    const prefix = `${requireExecutionScopeId(sessionOrScopeId)}::`;
    let removed = 0;
    for (const key of Array.from(this.agentStates.keys())) {
      if (key.startsWith(prefix)) {
        this.agentStates.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  updateAgentStatus(sessionOrScopeId: string, agentId: AgentRole, status: AgentState['status']): AgentState {
    const state = this.ensureAgentState(sessionOrScopeId, agentId);
    state.status = status;
    state.lastActivity = nowIso();
    if (status === 'error') {
      state.error = 'Agent turn failed';
    } else {
      delete state.error;
    }
    return state;
  }

  createDefaultAgentConfig(agentId: AgentRole): AgentConfig {
    return {
      agentId,
      systemPrompt: '',
      modelProvider: '',
      modelName: '',
      temperature: 0.7,
    };
  }

  getOrCreateAgentConfig(agentId: AgentRole): AgentConfig {
    const existing = this.agentConfigs.get(agentId);
    if (existing) return existing;
    const config = this.createDefaultAgentConfig(agentId);
    this.agentConfigs.set(agentId, config);
    return config;
  }

  configureAgent(agentId: AgentRole, config: Partial<AgentConfig>): void {
    const existing = this.getOrCreateAgentConfig(agentId);
    this.agentConfigs.set(agentId, { ...existing, ...config });
  }

  getAgentConfig(agentId: AgentRole): AgentConfig | null {
    return this.agentConfigs.get(agentId) ?? null;
  }

  applyLlmConfig(compiledRoutes: LlmAgentRoute[]): void {
    const routeMap = new Map(compiledRoutes.map((route) => [route.agentId, route]));
    for (const [agentId, agentConfig] of this.agentConfigs.entries()) {
      const route = routeMap.get(agentId);
      this.agentConfigs.set(agentId, {
        ...agentConfig,
        modelProvider: route?.providerId ?? '',
        modelName: route?.modelId ?? '',
      });
    }
  }

  getSlot(slotKey: string): AgentSlot | undefined {
    return this.agentSlots.get(slotKey);
  }

  isQuarantined(slotKey: string): boolean {
    return this.quarantinedSlots.has(slotKey);
  }

  /** Keep an orphaned slot key reserved until its provider/tool loop settles. */
  quarantineSlot(slotKey: string, completion: Promise<unknown>): void {
    if (this.quarantinedSlots.has(slotKey)) return;
    const tracked = Promise.resolve(completion).then(
      () => undefined,
      () => undefined,
    );
    this.quarantinedSlots.set(slotKey, tracked);
    void tracked.then(() => {
      if (this.quarantinedSlots.get(slotKey) === tracked) {
        this.quarantinedSlots.delete(slotKey);
      }
    });
  }

  setSlot(slotKey: string, slot: AgentSlot): void {
    this.agentSlots.set(slotKey, slot);
  }

  deleteSlot(slotKey: string): void {
    this.agentSlots.delete(slotKey);
  }

  /**
   * Turn 开始：用磁盘/journal 物化的 messages 覆盖 slot 内存历史。
   * Agent 不跨 turn 持有 canonical history。
   */
  rehydrate(slot: AgentSlot, messages: AgentMessage[]): void {
    slot.agent.rehydrateMessages(messages);
  }

  /**
   * Turn 结束：清空 slot 内存 messages。
   * 持久化由 ConversationService → conversation.jsonl 负责（单一真相）。
   */
  flush(slot: AgentSlot): void {
    slot.agent.clearMessages();
  }

  /** 分支切换 / 重写 / session 删除：丢弃该 scope 下 slot 执行缓存与 AgentState。 */
  syncSession(sessionId: string): void {
    const prefix = `${requireExecutionScopeId(sessionId)}::`;
    for (const key of Array.from(this.agentSlots.keys())) {
      if (key.startsWith(prefix)) {
        const slot = this.agentSlots.get(key);
        if (slot) {
          try {
            slot.agent.abort();
          } catch {
            // ignore
          }
          if (slot.agent.activeLoopPromise) {
            this.quarantineSlot(key, slot.agent.activeLoopPromise);
          }
          slot.agent.clearMessages();
        }
        this.agentSlots.delete(key);
      }
    }
    this.purgeAgentStatesForScope(sessionId);
  }
}

export type AgentStatus = 'idle' | 'thinking' | 'executing' | 'waiting' | 'complete' | 'error';

export interface AgentConfig {
  agentId: AgentRole;
  systemPrompt: string;
  modelProvider: LlmProviderId;
  modelName: string;
  temperature?: number;
}

export interface AgentState {
  agentId: AgentRole;
  /** Session or ephemeral execution scope that owns this status projection. */
  sessionId: string;
  status: AgentStatus;
  brief?: string;
  lastActivity: string;
  error?: string;
}
