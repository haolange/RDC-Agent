import { expect, it } from 'vitest';
import { approvedInvestigationContract } from './approvedInvestigationContract';
import type { ExecutionOffer } from './executionOffer';

const offer: ExecutionOffer = {
  offerId: '5f0c1f8e-3a2b-4c6d-9e7f-0a1b2c3d4e5f',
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
