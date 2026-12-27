import { AppError } from '@shared/errors/appError';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../settings/settings-core/SettingsService', () => ({
  settingsService: {
    snapshot: () => ({ revision: 1, user: { appearance: { language: 'zh-CN' } } }),
  },
}));
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { AgentRecoveryAbortError, classifyRecoveryCategory } from '../agent-runtime/agent/ErrorRecovery';
import { AgentLoopTerminationError } from '../agent-runtime/agent/LoopProgressGuard';
import {
  ProviderEmptyStreamError,
  ProviderHttpError,
  ProviderWireFailureError,
} from '../agent-runtime/providers/internal/http';
import { MissionCompletionError } from '../investigation/missionCompletionContract';
import { InvestigationError } from '../investigation/investigationErrors';
import { RdcRecoveryBlockedError } from '../agent-runtime/orchestration/RuntimeCaptureRecovery';
import { createTurnFailedDiagnostic } from './ConversationTurnDiagnostic';

const ROUTE = {
  agentId: 'plan' as const,
  providerId: 'anthropic',
  modelId: 'claude-opus-5',
};

describe('conversation turn failure classification', () => {
  it.each([
    ['refusal', '拒绝'],
    ['filtered', '过滤'],
    ['tool_generation', '工具调用'],
  ] as const)('preserves %s through recovery without guessing from the provider text', (kind, word) => {
    const cause = new ProviderWireFailureError('test', 'HTTP 401: quota timeout', { kind });
    const category = classifyRecoveryCategory(cause);
    expect(category).toBe(kind);
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new AgentRecoveryAbortError('recovery ended', { cause, category, attempts: 1, maxAttempts: 1 }),
    );
    expect(diagnostic.userMessage).toContain(word);
    expect(diagnostic.userMessage).not.toContain('401');
  });
  it('classifies no-progress termination independently from provider failures', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new AgentLoopTerminationError('AGENT_NO_PROGRESS', 'same tool round repeated three times', { turn: 3 }),
    );
    expect(diagnostic.code).toBe('CONVERSATION_AGENT_LOOP_STALLED');
    expect(diagnostic.userMessage).toContain('连续三轮');
    expect(diagnostic.userMessage).not.toContain(String.fromCodePoint(0xfffd));
  });

  it('ends on the specific blocker of a stuck replay instead of a model request failure', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new RdcRecoveryBlockedError('RDC_RECOVERY_PROCESS_UNEXPLAINED', 'the live daemon is not the verified daemon.'),
    );
    expect(diagnostic.code).toBe('CONVERSATION_RDC_RECOVERY_BLOCKED');
    expect(diagnostic.technicalMessage).toContain('RDC_RECOVERY_PROCESS_UNEXPLAINED');
    expect(diagnostic.userMessage).not.toContain('RDC_');
  });

  it('ends on a closing review that could not finish, keeping its code in the copied details only', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new AppError('CLOSING_REVIEW_TIMEOUT', 'no verdict within 300 seconds.'),
    );
    expect(diagnostic.code).toBe('CONVERSATION_CLOSING_REVIEW_FAILED');
    expect(diagnostic.technicalMessage).toContain('CLOSING_REVIEW_TIMEOUT');
    expect(diagnostic.userMessage).toContain('计划仍然开启');
    expect(diagnostic.userMessage).not.toContain('CLOSING_');
  });

  it('does not describe an unchanged runtime obligation as repeated tool calls', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new AgentLoopTerminationError(
        'AGENT_NO_PROGRESS',
        'The runtime obligation remained unchanged after a continuation without tool work.',
        { turn: 3, noProgressReason: 'runtime-obligation' },
      ),
    );
    expect(diagnostic.code).toBe('CONVERSATION_AGENT_LOOP_STALLED');
    expect(diagnostic.userMessage).toContain('未完成的条件');
    expect(diagnostic.userMessage).not.toContain('连续三轮');
  });

  it('classifies pending continuation at max turns independently from provider failures', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new AgentLoopTerminationError('AGENT_MAX_TURNS_EXCEEDED', 'continuation remained pending', {
        turn: 25,
        maxTurns: 25,
      }),
    );
    expect(diagnostic.code).toBe('CONVERSATION_AGENT_TURN_LIMIT_EXCEEDED');
    expect(diagnostic.userMessage).toContain('25 轮的上限');
  });

  it('classifies an unclosed direct Task as a local completion failure', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new Error('TASK_COMPLETION_DENIED: Direct Task executions must be settled before the parent turn completes.'),
    );
    expect(diagnostic.code).toBe('CONVERSATION_TASK_COMPLETION_DENIED');
    expect(diagnostic.userMessage).toContain('没收尾的任务');
    expect(diagnostic.userMessage).not.toContain('服务商');
  });

  it('classifies 401 as an auth failure with structured technicalMessage', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new ProviderHttpError('anthropic', 401, 'invalid api key', 'unauthorized'),
    );
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('认证或权限失败');
    expect(diagnostic.technicalMessage).toBe('provider HTTP 401 · attempts 1/1 · unauthorized');
  });

  it('classifies 429 quota as a rate-limit failure', () => {
    const diagnostic = createTurnFailedDiagnostic(ROUTE, new Error('429 quota exceeded'));
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('额度不足或被限流');
    expect(diagnostic.technicalMessage).toBe('provider HTTP 429 · attempts 1/1 · 429 quota exceeded');
  });

  it('classifies real HTTP 5xx as a server failure that includes status', () => {
    const original = new ProviderHttpError('anthropic', 503, 'upstream exploded', '{"error":"boom"}');
    const abort = new AgentRecoveryAbortError('[Recovery abort] server_error retries exhausted', {
      cause: original,
      category: 'server_error',
      attempts: 4,
      maxAttempts: 4,
      lastStatus: 503,
      bodySnippet: '{"error":"boom"}',
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('服务端出错');
    expect(diagnostic.technicalMessage).toContain('503');
    expect(diagnostic.technicalMessage).toBe('provider HTTP 503 · attempts 4/4 · {"error":"boom"}');
  });

  it('classifies empty stream separately from HTTP 5xx', () => {
    const original = new ProviderEmptyStreamError('openai-responses');
    const abort = new AgentRecoveryAbortError('[Recovery abort] empty_stream retries exhausted', {
      cause: original,
      category: 'empty_stream',
      attempts: 2,
      maxAttempts: 2,
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('服务没有返回答复或工具调用');
    expect(diagnostic.technicalMessage).toBe(
      'provider HTTP n/a · attempts 2/2 · PROVIDER_STREAM_EMPTY: Provider stream ended without assistant output or structured tool call.',
    );
  });

  it('classifies network reset as a network failure', () => {
    const diagnostic = createTurnFailedDiagnostic(ROUTE, new Error('read ECONNRESET'));
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('网络连接失败');
    expect(diagnostic.technicalMessage).toBe('provider HTTP n/a · attempts 1/1 · read ECONNRESET');
  });

  it.each([
    ['COMPACTION_AUTHORITY_TOO_LARGE', 'authoritative state exceeds the bounded input.'],
    ['COMPACTION_INCOMPLETE', 'provider ended with length; original context retained.'],
    ['CONTEXT_CANNOT_FIT', 'candidate does not provide a usable window; original history retained.'],
  ] as const)('reports a failed compaction (%s) without blaming the provider', (code, detail) => {
    const original = new AppError(code, detail);
    const abort = new AgentRecoveryAbortError('[Recovery abort] unrecoverable error', {
      cause: original,
      category: 'unknown',
      attempts: 1,
      maxAttempts: 1,
      bodySnippet: original.message,
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_CONTEXT_COMPACTION_FAILED');
    expect(diagnostic.userMessage).toContain('上下文检查点没有建立');
    expect(diagnostic.userMessage).toContain('原始会话和调查证据都保留着');
    expect(diagnostic.userMessage).not.toContain('服务商');
    expect(diagnostic.technicalMessage).toContain(code);
  });

  it('reports a local artifact quota failure without blaming the model route', () => {
    const quota = new SessionArtifactError('ARTIFACT_QUOTA_EXCEEDED', 'tool-outputs would have 257 files (cap 256).');
    const abort = new AgentRecoveryAbortError('[Recovery abort] unrecoverable error', {
      cause: quota,
      category: 'unknown',
      attempts: 1,
      maxAttempts: 1,
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_ARTIFACT_QUOTA_EXCEEDED');
    expect(diagnostic.userMessage).toContain('本地会话文件的配额');
    expect(diagnostic.userMessage).not.toContain('服务商');
    expect(diagnostic.technicalMessage).toContain('ARTIFACT_QUOTA_EXCEEDED');
  });
  it('reports retained-window artifact size failures as local context errors', () => {
    const abort = new AgentRecoveryAbortError('[Recovery abort] unrecoverable error', {
      cause: new SessionArtifactError('ARTIFACT_TOO_LARGE', '3565679 bytes exceeds 2097152 bytes.'),
      category: 'unknown',
      attempts: 4,
      maxAttempts: 1,
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_CONTEXT_COMPACTION_FAILED');
    expect(diagnostic.userMessage).toContain('本地上下文文件');
    expect(diagnostic.userMessage).not.toMatch(/账号|额度|服务商/);
    expect(diagnostic.technicalMessage).toContain('ARTIFACT_TOO_LARGE');
  });

  it('reports investigation integrity failures during compaction as local context failures', () => {
    const invalidEvidence = new InvestigationError(
      'INVESTIGATION_REF_UNRESOLVED',
      'strong observed tool evidence requires an artifactRef',
      { invariantId: 'S-CTX-01' },
    );
    const abort = new AgentRecoveryAbortError('[Recovery abort] unrecoverable error', {
      cause: invalidEvidence,
      category: 'unknown',
      attempts: 1,
      maxAttempts: 1,
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_CONTEXT_COMPACTION_FAILED');
    expect(diagnostic.userMessage).toContain('调查记录无法建立');
    expect(diagnostic.userMessage).not.toContain('服务商');
    expect(diagnostic.technicalMessage).toContain('INVESTIGATION_REF_UNRESOLVED');
  });

  it('classifies stream protocol violations independently from account failures', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new AgentRecoveryAbortError(
        '[Recovery abort] PROVIDER_STREAM_BLOCK_CLOSED: Provider emitted delta after closing virtual:reasoning.',
        {
          cause: new Error('Provider emitted delta after closing virtual:reasoning.'),
          category: 'stream_protocol',
          attempts: 1,
          maxAttempts: 1,
          streamCode: 'PROVIDER_STREAM_BLOCK_CLOSED',
        },
      ),
    );
    expect(diagnostic.code).toBe('CONVERSATION_PROVIDER_STREAM_PROTOCOL_VIOLATION');
    expect(diagnostic.userMessage).toContain('完整性');
    expect(diagnostic.technicalMessage).toContain('PROVIDER_STREAM_BLOCK_CLOSED');
    expect(diagnostic.userMessage).toContain('claude-opus-5');
    expect(diagnostic.userMessage).not.toMatch(/账号|额度|网络|应用自身/);
    expect(diagnostic.userMessage).not.toContain('请检查该账号');
  });

  it('does not disguise attachment failures as provider request failures', () => {
    const diagnostic = createTurnFailedDiagnostic(
      ROUTE,
      new Error('VISION_INPUT_UNSUPPORTED: the selected model route does not accept image attachments.'),
    );
    expect(diagnostic.code).toBe('VISION_INPUT_UNSUPPORTED');
    expect(diagnostic.userMessage).not.toContain('额度或网络');
  });

  it('classifies Mission completion denial independently from provider failures', () => {
    const diagnostic = createTurnFailedDiagnostic(
      { agentId: 'debugger', providerId: 'anthropic', modelId: 'claude-opus-5' },
      new MissionCompletionError('missing_report', 'debugger cannot complete without a ready report'),
    );
    expect(diagnostic.code).toBe('MISSION_COMPLETION_DENIED');
    expect(diagnostic.userMessage).toContain('本次调查尚未完成');
    expect(diagnostic.userMessage).not.toContain('额度或网络');
  });

  it('classifies raw ProviderStreamProtocolError the same way', () => {
    const error = new Error('Provider emitted delta after closing virtual:reasoning.');
    error.name = 'ProviderStreamProtocolError';
    (error as { code?: string }).code = 'PROVIDER_STREAM_BLOCK_CLOSED';
    const diagnostic = createTurnFailedDiagnostic(ROUTE, error);
    expect(diagnostic.code).toBe('CONVERSATION_PROVIDER_STREAM_PROTOCOL_VIOLATION');
    expect(diagnostic.userMessage).not.toContain('请检查该账号');
  });

  it('classifies capacity / high demand as overloaded with a specific userMessage', () => {
    const original = new ProviderWireFailureError(
      'openai-responses',
      'The model is currently at capacity due to high demand. Please try again in a few minutes',
      {
        bodyText: '{"type":"error","message":"The model is currently at capacity due to high demand."}',
      },
    );
    const abort = new AgentRecoveryAbortError('[Recovery abort] overloaded retries exhausted', {
      cause: original,
      category: 'overloaded',
      attempts: 3,
      maxAttempts: 3,
      bodySnippet: original.bodyText,
    });
    const diagnostic = createTurnFailedDiagnostic(
      { agentId: 'plan', providerId: 'grok-account', modelId: 'grok-4.6' },
      abort,
    );
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('繁忙或容量不足');
    expect(diagnostic.userMessage).not.toContain('请检查该账号');
    expect(diagnostic.technicalMessage).toBe(
      'provider HTTP n/a · attempts 3/3 · {"type":"error","message":"The model is currently at capacity due to high demand."}',
    );
  });

  it('classifies Grok tool-schema invalid-argument as a request failure, not generic', () => {
    const original = new ProviderHttpError(
      'openai-responses',
      400,
      'invalid-argument',
      '{"code":"invalid-argument","error":"shell: tool parameter root must be an object type (root schema is an anyOf/oneOf union with a non-object branch)"}',
    );
    const abort = new AgentRecoveryAbortError('[Recovery abort] unrecoverable error', {
      cause: original,
      category: 'unknown',
      attempts: 1,
      maxAttempts: 1,
      lastStatus: 400,
      bodySnippet: original.bodyText,
    });
    const diagnostic = createTurnFailedDiagnostic(
      { agentId: 'general', providerId: 'grok-account', modelId: 'grok-4.6' },
      abort,
    );
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('工具或参数格式');
    expect(diagnostic.userMessage).not.toContain('额度或网络');
    expect(diagnostic.technicalMessage).toContain('HTTP 400');
    expect(diagnostic.technicalMessage).toContain('invalid-argument');
  });

  it('classifies a missing OpenCode session header as a request failure, not generic', () => {
    const original = new ProviderHttpError(
      'openai-compatible',
      400,
      'MissingSessionID',
      '{"type":"error","error":{"type":"MissingSessionID","message":"Request is missing x-opencode-session"}}',
    );
    const diagnostic = createTurnFailedDiagnostic(
      { agentId: 'general', providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      original,
    );
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('工具或参数格式');
    expect(diagnostic.userMessage).not.toContain('额度或网络');
    expect(diagnostic.technicalMessage).toContain('MissingSessionID');
  });

  it('classifies model-not-found as a model failure, not generic', () => {
    const original = new ProviderHttpError(
      'openai-responses',
      404,
      'model_not_found',
      '{"error":{"code":"model_not_found","message":"The model grok-4.6 does not exist"}}',
    );
    const diagnostic = createTurnFailedDiagnostic(
      { agentId: 'general', providerId: 'grok-account', modelId: 'grok-4.6' },
      original,
    );
    expect(diagnostic.userMessage).toContain('没有这个模型');
    expect(diagnostic.userMessage).not.toContain('额度或网络');
  });

  it('classifies ProviderWireFailureError abort with provider HTTP n/a technicalMessage', () => {
    const original = new ProviderWireFailureError('openai-responses', 'Account suspended by provider', {
      code: 'account_suspended',
      bodyText: '{"code":"account_suspended"}',
    });
    const abort = new AgentRecoveryAbortError('[Recovery abort] unrecoverable error', {
      cause: original,
      category: 'unknown',
      attempts: 1,
      maxAttempts: 1,
      bodySnippet: original.bodyText,
    });
    const diagnostic = createTurnFailedDiagnostic(ROUTE, abort);
    expect(diagnostic.code).toBe('CONVERSATION_LLM_REQUEST_FAILED');
    expect(diagnostic.userMessage).toContain('请求没有成功');
    expect(diagnostic.technicalMessage).toBe('provider HTTP n/a · attempts 1/1 · {"code":"account_suspended"}');
  });
});
