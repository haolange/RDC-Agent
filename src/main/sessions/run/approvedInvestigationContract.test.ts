import { expect, it } from 'vitest';
import { approvedInvestigationContract } from './approvedInvestigationContract';
import type { ExecutionOffer } from './executionOffer';

const offer: ExecutionOffer = {
  sourceAgentId: 'analyzer',
  targetAgentId: 'general',
  plan: { uri: 'session://plans/old.md', hash: 'a'.repeat(64) },
  requiredSkillIds: [],
  label: 'Continue',
  prompt: 'Execute',
  approvedAt: 1,
};

it('requires a matching reviewed investigation contract for a Mission handoff', () => {
  expect(() => approvedInvestigationContract(offer, null)).toThrow('APPROVED_PLAN_REVIEW_REQUIRED');
  expect(() => approvedInvestigationContract(offer, { mission: 'debugger' })).toThrow('APPROVED_PLAN_REVIEW_REQUIRED');
  expect(approvedInvestigationContract(offer, { mission: 'analyzer' })).toEqual({
    mission: 'analyzer',
  });
  expect(approvedInvestigationContract({ ...offer, sourceAgentId: 'custom' }, null)).toBeNull();
});
