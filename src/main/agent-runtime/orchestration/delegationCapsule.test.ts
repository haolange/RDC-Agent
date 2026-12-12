import { describe, expect, it } from 'vitest';
import { DELEGATION_CAPSULE_JSON_SCHEMA } from '@shared/types/delegationCapsule';
import { parseDelegationCapsule } from './delegationCapsule';

describe('delegation capsule list fields', () => {
  const minimal = { goal: 'g', task: 't', scope: 's', outputRequirements: 'o' };

  it('are optional in the tool schema and empty when omitted', () => {
    expect(DELEGATION_CAPSULE_JSON_SCHEMA.required).toEqual(['goal', 'task', 'scope', 'outputRequirements']);
    expect(parseDelegationCapsule(minimal)).toMatchObject({
      acceptedFacts: [],
      hypotheses: [],
      challengeRefs: [],
      negativePaths: [],
      inputArtifactRefs: [],
      stopConditions: [],
      requiredSkillIds: [],
    });
  });

  it('still requires the goal, task, scope and output requirements', () => {
    expect(() => parseDelegationCapsule({ ...minimal, outputRequirements: undefined })).toThrow(
      'DELEGATION_CAPSULE_INVALID',
    );
  });
});
