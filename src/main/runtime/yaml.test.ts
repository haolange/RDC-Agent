import { describe, expect, it } from 'vitest';
import { stringifyYaml } from './yaml';

describe('stringifyYaml', () => {
  it('serializes a record as YAML', () => {
    expect(stringifyYaml({ a: 1 })).toMatch(/a:/);
  });
});
