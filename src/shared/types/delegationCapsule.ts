const stringSchema = { type: 'string', minLength: 1, maxLength: 4000 };
const arraySchema = { type: 'array', maxItems: 32, items: stringSchema };
const refsSchema = {
  ...arraySchema,
  description: 'Existing session:// artifact URIs only; not prose, IDs or hashes. Use [] when none exist.',
};
const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
export const DELEGATION_CAPSULE_JSON_SCHEMA = {
  ...object({
    goal: stringSchema,
    task: stringSchema,
    scope: stringSchema,
    acceptedFacts: {
      type: 'array',
      maxItems: 32,
      items: object({ statement: stringSchema, sourceRefs: refsSchema, qualification: stringSchema }),
    },
    hypotheses: arraySchema,
    challengeRefs: refsSchema,
    negativePaths: {
      type: 'array',
      maxItems: 32,
      items: object({
        path: stringSchema,
        reason: stringSchema,
        applicableWhen: stringSchema,
        recheckWhen: stringSchema,
      }),
    },
    inputArtifactRefs: {
      ...refsSchema,
      description:
        'Exact existing session:// URIs of raw artifacts the child reads that no investigation record references, such as a source file. Name records in subjectIds. Artifact IDs mentioned in scope are not read grants.',
    },
    subjectIds: {
      type: 'array',
      maxItems: 32,
      items: { type: 'string', minLength: 1, maxLength: 256 },
      description:
        'IDs of the Claim, Experiment or Evidence records the delegation is about (a record ID or its invart- artifact ID), or a Task whose evidence deliverables name them. Main grants each current record with what it depends on. A review (skeptic-review) starts only when every subject has its review materials; otherwise the refusal lists what is missing.',
    },
    outputRequirements: stringSchema,
    stopConditions: arraySchema,
    requiredSkillIds: arraySchema,
    budget: {
      type: 'object',
      description:
        "Omit unless the user or the plan set a limit; the child then shares this turn's. A limit here is a hard stop: every child tool call counts, reading methods, records and artifacts and saving findings included. Only turn_complete is free.",
      additionalProperties: false,
      properties: {
        maxToolCalls: { type: 'integer', minimum: 1 },
        maxWallTimeMs: { type: 'integer', minimum: 1 },
        maxSubagents: { type: 'integer', minimum: 0 },
      },
    },
    domainExtensions: {
      type: 'object',
      description:
        'Domain capability requests; no authorization is granted. The only one is a delegated RDC lease for a child that works on the live replay: exactly {"rdc":{"requiresLease":true}}.',
      properties: {
        rdc: {
          type: 'object',
          properties: { requiresLease: { type: 'boolean', enum: [true] } },
          required: ['requiresLease'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    profile: {
      ...stringSchema,
      description:
        'Agent identity ID, e.g. general; omit to use the calling identity, which a Mission cannot do. Model and reasoning come from that Agent configuration.',
    },
  }),
  // The list fields are optional: omitted means empty.
  required: ['goal', 'task', 'scope', 'outputRequirements'],
};
