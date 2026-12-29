import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ToolApprovalRequestPanel } from './ToolApprovalRequestPanel';
import { findPendingToolApproval } from './toolApprovalRequestModel';
import type { ConversationMessage } from '@shared/types/conversation';

vi.mock('./useToolApprovalSubmit', () => ({ useToolApprovalSubmit: () => vi.fn() }));

it('says on the approve button that approving a fetch lets the session reach that host', () => {
  const message = {
    id: 'm',
    sessionId: 's',
    turnId: 't',
    role: 'assistant',
    status: 'streaming',
    content: '',
    createdAt: 1,
    updatedAt: 1,
    workTrace: {
      blocks: [
        {
          id: 'b',
          toolCalls: [
            {
              id: 'fetch',
              toolName: 'web_fetch',
              status: 'pending',
              startedAt: 1,
              approval: {
                approvalId: 'a',
                status: 'pending',
                risk: 'medium',
                reason: 'Network tool "web_fetch" requires approval in the current permission mode.',
                sessionHost: 'docs.unrealengine.com',
              },
            },
          ],
        },
      ],
    },
  } as unknown as ConversationMessage;
  const request = findPendingToolApproval([message])!;
  expect(request.sessionHost).toBe('docs.unrealengine.com');
  const markup = renderToStaticMarkup(createElement(ToolApprovalRequestPanel, { request }));
  expect(markup).toContain('当前权限模式要求先审批网页抓取。');
  expect(markup).not.toContain('web_fetch');
  expect(markup).toContain('本会话允许 docs.unrealengine.com');
  expect(markup).not.toContain('批准一次');
  const once = renderToStaticMarkup(
    createElement(ToolApprovalRequestPanel, { request: { ...request, sessionHost: undefined } }),
  );
  expect(once).toContain('批准一次');
});

it('shows the RenderDoc action and exact overwrite target without exposing protocol fields', () => {
  const markup = renderToStaticMarkup(
    createElement(ToolApprovalRequestPanel, {
      request: {
        sessionId: 'session',
        turnId: 'turn',
        approvalId: 'approval',
        toolName: 'rdc',
        risk: 'high',
        question: 'RDC tool access: execute. rd.texture.save_png.\nReplace existing file: D:/review/frame.png',
      },
    }),
  );
  expect(markup).toContain('RenderDoc');
  expect(markup).toContain('save png');
  expect(markup).toContain('覆盖已有文件 D:/review/frame.png');
  expect(markup).toContain('批准一次');
  expect(markup).not.toMatch(/RDC tool access|rd\.texture\.save_png|Replace existing file/);
});
