import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { translate } from '../../i18n';
import { localizedTranslator } from '../../i18n/messages';
import { ToolApprovalCallout } from './WorkProcessToolCardParts';
import { createToolRowForPresentation } from './workProcessToolRows';
import type { ConversationToolCall } from '@shared/types/conversation';

vi.mock('../../i18n', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../i18n')>();
  return {
    ...original,
    useI18n: () => ({
      language: 'en',
      t: (key: Parameters<typeof original.translate>[1]) => original.translate('en', key),
    }),
  };
});

it('translates operation risk, review source and non-execution labels independently of the host reason', () => {
  const row = createToolRowForPresentation(
    {
      id: 'approval',
      toolName: 'shell',
      status: 'error',
      startedAt: 1,
      approval: {
        approvalId: 'approval',
        status: 'rejected',
        risk: 'high',
        reviewMethod: 'model',
        reviewer: 'auto_review',
        errorCode: 'REVIEW_TIMEOUT',
        reason: 'Host timeout detail.',
      },
    },
    localizedTranslator('en'),
  );
  if (row.type !== 'tool' || !row.approval) throw new Error('expected approval row');
  const html = renderToStaticMarkup(createElement(ToolApprovalCallout, { approval: row.approval }));
  for (const key of [
    'chat.workProcessReviewIncomplete',
    'chat.workProcessRiskHigh',
    'chat.workProcessModelReview',
    'chat.workProcessNotExecuted',
  ] as const) {
    expect(html).toContain(translate('en', key));
  }
  expect(html).toContain('Host timeout detail.');
  expect(html).not.toContain('风险：high');
});

it.each(['en', 'zh-CN'] as const)(
  'distinguishes withdrawn approvals from stopped tools in %s without altering raw content',
  (language) => {
    const t = localizedTranslator(language);
    const call: ConversationToolCall = {
      id: 'continued-command',
      toolName: 'shell',
      status: 'complete',
      startedAt: 1,
      executionStartedAt: 2,
      completedAt: 3,
      resultPreview: '原始 output: PERMISSION_MODE_CHANGED',
      approval: {
        approvalId: 'old-request',
        status: 'cancelled',
        errorCode: 'PERMISSION_MODE_CHANGED',
        reason: 'PERMISSION_MODE_CHANGED',
        answer: 'PERMISSION_MODE_CHANGED',
      },
    };
    const original = JSON.stringify(call);
    const row = createToolRowForPresentation(call, t);
    if (row.type !== 'tool' || !row.approval) throw new Error('expected approval row');
    expect(row.status).toBe('complete');
    expect(row.verb).toBe(t('chat.workProcessVerb.shellComplete'));
    expect(row.approval.status).toBe('cancelled');
    expect(row.approval.verb).toBe(t('chat.workProcessApprovalModeChanged'));
    expect(row.approval.message).toBe(t('chat.workProcessApprovalModeChangedMessage'));
    expect(row.diagnostics).toContainEqual(expect.objectContaining({ value: call.resultPreview }));
    expect(JSON.stringify(call)).toBe(original);
    const html = renderToStaticMarkup(createElement(ToolApprovalCallout, { approval: row.approval }));
    expect(html).toContain(t('chat.workProcessApprovalModeChanged'));

    const stopped = createToolRowForPresentation(
      {
        ...call,
        status: 'cancelled',
        approval: {
          ...call.approval!,
          errorCode: 'PERMISSION_REVIEW_CANCELLED',
        },
      },
      t,
    );
    if (stopped.type !== 'tool' || !stopped.approval) throw new Error('expected stopped tool');
    expect(stopped.status).toBe('cancelled');
    expect(stopped.approval.verb).toBe(t('chat.workProcessApprovalCancelled'));
    // A raw string alone cannot impersonate a typed host cancellation reason.
    expect(stopped.approval.message).toBe('PERMISSION_MODE_CHANGED');
  },
);

it('keeps delegated rule receipts and replay payloads in diagnostics without printing them as results', () => {
  const t = localizedTranslator('zh-CN');
  const receipt = 'The assembled tool access is permitted.';
  const call = { id: 'read', startedAt: 1, status: 'complete' } as const;
  const approval = createToolRowForPresentation(
    {
      ...call,
      toolName: 'gpu',
      argsPreview: 'Child execution execution_123',
      delegatedRequest: {
        executionId: 'execution_123',
        childSessionId: 'child',
        turnId: 'child-turn',
        toolCallId: 'read',
      },
      resultPreview: receipt,
      approval: {
        approvalId: 'review',
        status: 'approved',
        reviewMethod: 'rule',
        reviewer: 'auto_review',
        reason: receipt,
      },
    },
    t,
  );
  expect(approval).toMatchObject({
    verb: '规则检查通过',
    target: '',
    previewLines: [],
    diagnostics: expect.arrayContaining([expect.objectContaining({ value: receipt })]),
  });
  const raw = '{"action":"capture_restore","receipt":{"uri":"session://tool-output"}}';
  const restored = createToolRowForPresentation(
    { ...call, toolName: 'gpu', argsPreview: '{"action":"capture_restore"}', resultPreview: raw },
    t,
  );
  expect(restored).toMatchObject({
    verb: '已恢复回放位置',
    target: '',
    previewLines: [],
    diagnostics: expect.arrayContaining([expect.objectContaining({ value: raw })]),
  });
});

it('explains a locked task without runtime instructions', () => {
  const error =
    'TASK_STATE_INVALID: Completed Task definitions cannot change. To continue the same goal, start another execution.';
  const row = createToolRowForPresentation(
    { id: 'locked', toolName: 'task_update', startedAt: 1, status: 'error', error },
    localizedTranslator('zh-CN'),
  );
  expect(row).toMatchObject({
    diagnosticCaption: '已完成的任务不能修改，请重新执行。',
    diagnostics: expect.arrayContaining([expect.objectContaining({ value: error })]),
  });
});

it('keeps component validation instructions out of the answer timeline', () => {
  const error = 'surface rejected: root: a component id is lowercase letters, digits and hyphens';
  const row = createToolRowForPresentation(
    { id: 'surface', toolName: 'present_ui', startedAt: 1, status: 'error', error },
    localizedTranslator('zh-CN'),
  );
  expect(row).toMatchObject({
    diagnosticCaption: translate('zh-CN', 'errors.CHAT_SURFACE_REJECTED'),
    diagnostics: expect.arrayContaining([expect.objectContaining({ value: error })]),
  });
});
