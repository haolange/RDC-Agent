import { describe, expect, it, vi } from 'vitest';

const audit = vi.hoisted(() => ({ record: vi.fn() }));
const evaluate = vi.hoisted(() => vi.fn());
const approvals = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../runtime/AuditLog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/AuditLog')>()),
  auditLog: audit,
}));
vi.mock('./AgentPermissionPolicy', () => ({ agentPermissionPolicyService: { evaluate } }));
vi.mock('./AgentToolApprovalRequestService', () => ({ agentToolApprovalRequestService: approvals }));

import { AuditWriteFailedError } from '../../runtime/AuditLog';
import { authorizeToolPermission } from './ToolPermissionAuthorization';
import { grantedNetworkHosts } from './NetworkHostGrants';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';

const input = {
  decision: {
    tool: { spec: {} },
    toolCall: { type: 'toolCall' as const, id: 'tc-1', name: 'read_file', arguments: { path: 'a.txt' } },
  },
  assertLive: vi.fn(),
} as unknown as Parameters<typeof authorizeToolPermission>[0];
const state = {} as RuntimePermissionState;

describe('tool permission authorization', () => {
  it('records a policy allow before the tool may run, and refuses the call when that record cannot be written', async () => {
    evaluate.mockReturnValue({ action: 'allow', risk: 'low', temporaryPathRoots: [] });
    await expect(authorizeToolPermission(input, state, new AbortController().signal)).resolves.toMatchObject({
      action: 'allow',
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'tool-decision', decidedBy: 'policy', approved: true, tool: 'read_file' }),
    );

    audit.record.mockImplementationOnce(() => {
      throw new AuditWriteFailedError(new Error('disk full'));
    });
    await expect(authorizeToolPermission(input, state, new AbortController().signal)).rejects.toThrow(
      /^AUDIT_WRITE_FAILED: /u,
    );
  });

  it('refuses with the code that says who refused: the policy itself, or a call no turn can ask the user about', async () => {
    evaluate.mockReturnValue({
      action: 'deny',
      code: 'FILE_WRITE_PROTECTED',
      reason: 'captures are never written.',
      risk: 'high',
      temporaryPathRoots: [],
    });
    await expect(authorizeToolPermission(input, state, new AbortController().signal)).rejects.toMatchObject({
      code: 'FILE_WRITE_PROTECTED',
      message: 'FILE_WRITE_PROTECTED: captures are never written.',
    });
    expect(audit.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ approved: false, reason: 'FILE_WRITE_PROTECTED: captures are never written.' }),
    );

    evaluate.mockReturnValue({ action: 'ask_user', risk: 'medium', temporaryPathRoots: [] });
    await expect(authorizeToolPermission(input, state, new AbortController().signal)).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
    });
  });

  it('lets the session reach a host once the user approves it, and only after approval', async () => {
    const fetch = {
      decision: {
        tool: { effects: { network: { url: 'url' } } },
        toolCall: { type: 'toolCall' as const, id: 'tc-2', name: 'web_fetch', arguments: { url: 'https://a.test/x' } },
      },
      approval: { sessionId: 'session-hosts', turnId: 'turn', toolCallId: 'tc-2' },
      assertLive: vi.fn(),
    } as unknown as Parameters<typeof authorizeToolPermission>[0];
    evaluate.mockReturnValue({ action: 'ask_user', risk: 'medium', temporaryPathRoots: [], sessionHost: 'a.test' });

    approvals.request.mockResolvedValueOnce(false);
    await expect(authorizeToolPermission(fetch, state, new AbortController().signal)).rejects.toMatchObject({
      code: 'USER_DENIED',
    });
    expect(grantedNetworkHosts('session-hosts').has('a.test')).toBe(false);

    approvals.request.mockResolvedValueOnce(true);
    await authorizeToolPermission(fetch, state, new AbortController().signal);
    expect(approvals.request).toHaveBeenLastCalledWith(expect.objectContaining({ sessionHost: 'a.test' }));
    expect(grantedNetworkHosts('session-hosts').has('a.test')).toBe(true);
    expect(evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ grantedNetworkHosts: new Set() }));
  });
});
