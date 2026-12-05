import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createInvestigationHarness, recordedExperiment, SESSION_ID } from '../testing/investigationTestFixtures';
import { assertVisualValidationReceipted } from './experimentVisualValidation';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function setup() {
  const { resolver } = createInvestigationHarness();
  const hash = createHash('sha256').update(PNG).digest('hex');
  const image = `session://tool-outputs/image-${hash}.png`;
  resolver.write(SESSION_ID, image, PNG, { mimeType: 'image/png' });
  const experiment = (visualValidation: { before?: string; after?: string }) =>
    recordedExperiment({
      hypothesisClaimId: 'claim-1',
      baselineWorldStateId: 'ws-a',
      variantWorldStateId: 'ws-b',
      restoredWorldStateId: 'ws-a2',
      verifyEvidenceIds: [],
      visualValidation,
    });
  const receipt = (listed: string) =>
    resolver.write(
      SESSION_ID,
      'session://tool-outputs/read-1.json',
      JSON.stringify({
        owner: SESSION_ID,
        source: { toolName: 'read_file', toolCallId: 'call-1' },
        hash: 'a'.repeat(64),
        size: 1,
        mime: 'application/json',
        content: [{ type: 'image', ref: listed, hash, mimeType: 'image/png', bytes: PNG.length }],
        details: null,
      }),
      { mimeType: 'application/json' },
    );
  return { resolver, image, experiment, receipt };
}

describe('experiment visual validation on write', () => {
  it('rejects a description where an image reference belongs', () => {
    const { resolver, experiment } = setup();
    expect(() =>
      assertVisualValidationReceipted(resolver, SESSION_ID, experiment({ before: 'the shadow looks darker' })),
    ).toThrow(
      expect.objectContaining({
        code: 'INVESTIGATION_REF_UNRESOLVED',
        message: expect.stringMatching(/visualValidation\.before must be an image reference/),
      }),
    );
  });

  it('accepts a tool image only once a tool result of the session lists it', () => {
    const { resolver, image, experiment, receipt } = setup();
    expect(() => assertVisualValidationReceipted(resolver, SESSION_ID, experiment({ after: image }))).toThrow(
      /visualValidation\.after/,
    );
    receipt(image);
    expect(() => assertVisualValidationReceipted(resolver, SESSION_ID, experiment({ after: image }))).not.toThrow();
  });
});
