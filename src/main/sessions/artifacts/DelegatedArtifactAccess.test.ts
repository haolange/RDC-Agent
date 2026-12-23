import { describe, expect, it, vi } from 'vitest';
import { createInvestigationHarness, SESSION_ID } from '../../testing/investigationTestFixtures';
import { readArtifactPage } from '../../testing/readArtifactPage';
import {
  grantDelegatedArtifactAccess,
  resolveDelegatedArtifactRead,
  assertDelegatedArtifactWrite,
  delegatedOutputRefs,
  grantDelegatedOutput,
} from './DelegatedArtifactAccess';
import type { SessionArtifactResolver } from './SessionArtifactResolver';
const uri = 'session://tool-outputs/a.md';
const hash = 'a'.repeat(64);
describe('delegated artifact grants', () => {
  it('freezes root ownership/hash and refuses sibling or nested scope expansion', () => {
    const loadSync = vi.fn(() => ({ hash })) as unknown as SessionArtifactResolver['loadSync'];
    const release = grantDelegatedArtifactAccess('child', 'root', [uri], [], { loadSync });
    try {
      expect(() => assertDelegatedArtifactWrite('child', uri)).toThrow(/does not authorize/);
      grantDelegatedOutput('child', 'session://investigation/new.json', hash);
      expect(() => assertDelegatedArtifactWrite('child', 'session://investigation/new.json')).not.toThrow();
      expect(resolveDelegatedArtifactRead('child', uri)).toEqual({ sessionId: 'root', expectedHash: hash });
      expect(() => resolveDelegatedArtifactRead('child', 'session://tool-outputs/sibling.md', 'b'.repeat(64))).toThrow(
        /ARTIFACT_SESSION_DENIED/,
      );
      expect(() => resolveDelegatedArtifactRead('child', uri, 'b'.repeat(64))).toThrow(/ARTIFACT_HASH_MISMATCH/);
      expect(resolveDelegatedArtifactRead('child', uri, `sha256:${hash}`)).toEqual({
        sessionId: 'root',
        expectedHash: hash,
      });
      expect(() =>
        grantDelegatedArtifactAccess('grandchild', 'child', ['session://tool-outputs/sibling.md'], [], { loadSync }),
      ).toThrow(/exceeds/);
    } finally {
      release();
    }
    expect(resolveDelegatedArtifactRead('child', uri).sessionId).toBe('child');
  });
  it('propagates only verified child-created outputs to its immediate parent after release', () => {
    const loadSync = vi.fn(() => ({ hash })) as unknown as SessionArtifactResolver['loadSync'];
    const releaseParent = grantDelegatedArtifactAccess('parent-child', 'root', [uri], [], { loadSync });
    const releaseNested = grantDelegatedArtifactAccess('nested', 'parent-child', [uri], [], { loadSync });
    try {
      const output = 'session://investigation/nested-output.json';
      grantDelegatedOutput('nested', output, hash);
      expect(() => resolveDelegatedArtifactRead('parent-child', output)).toThrow();
      releaseNested();
      expect(resolveDelegatedArtifactRead('parent-child', output)).toEqual({ sessionId: 'root', expectedHash: hash });
      expect(() => resolveDelegatedArtifactRead('parent-child', 'session://investigation/unrelated.json')).toThrow();
      expect(() => assertDelegatedArtifactWrite('parent-child', output)).toThrow();
    } finally {
      releaseNested();
      releaseParent();
    }
  });
  it('does not publish partial grants when an input cannot be read', () => {
    const loadSync = vi.fn(() => {
      throw new Error('hash mismatch');
    }) as unknown as SessionArtifactResolver['loadSync'];
    expect(() => grantDelegatedArtifactAccess('child', 'root', [uri], [], { loadSync })).toThrow(/hash/);
    expect(resolveDelegatedArtifactRead('child', uri).sessionId).toBe('child');
  });
  it('pins the same granted version with or without an explicit matching hash and rejects changed content', () => {
    const { resolver } = createInvestigationHarness();
    const granted = resolver.write(SESSION_ID, 'session://tool-outputs/review-input.json', '{"reading":1}', {
      mimeType: 'application/json',
    });
    const release = grantDelegatedArtifactAccess('reviewer', SESSION_ID, [granted.uri], [], resolver);
    try {
      const scope = resolveDelegatedArtifactRead('reviewer', granted.uri);
      expect(resolveDelegatedArtifactRead('reviewer', granted.uri, granted.hash)).toEqual(scope);
      expect(readArtifactPage(resolver, scope.sessionId, granted.uri, { expectedHash: scope.expectedHash }).text).toBe(
        '{"reading":1}',
      );
      resolver.write(SESSION_ID, granted.uri, '{"reading":2}', { mimeType: 'application/json' });
      expect(() =>
        readArtifactPage(resolver, scope.sessionId, granted.uri, { expectedHash: scope.expectedHash }),
      ).toThrow(/ARTIFACT_HASH_MISMATCH/);
    } finally {
      release();
    }
  });
  it('lets a child replace the records an earlier run of its Task wrote, never beyond its parent', () => {
    const loadSync = vi.fn(() => ({ hash })) as unknown as SessionArtifactResolver['loadSync'];
    const inherited = 'session://investigation/records/earlier.json';
    const foreign = 'session://investigation/records/foreign.json';
    const releaseParent = grantDelegatedArtifactAccess('task-parent', 'root', [uri], [], { loadSync }, [inherited]);
    try {
      // The earlier output is readable and replaceable, and listed with the investigation records the child wrote.
      expect(() => assertDelegatedArtifactWrite('task-parent', inherited)).not.toThrow();
      expect(resolveDelegatedArtifactRead('task-parent', inherited)).toEqual({ sessionId: 'root', expectedHash: hash });
      expect(delegatedOutputRefs('task-parent', 'session://investigation/records/')).toEqual([
        { uri: inherited, hash },
      ]);
      // A nested child inherits only what its parent holds.
      const releaseNested = grantDelegatedArtifactAccess('task-nested', 'task-parent', [uri], [], { loadSync }, [
        inherited,
        foreign,
      ]);
      try {
        expect(() => assertDelegatedArtifactWrite('task-nested', inherited)).not.toThrow();
        expect(() => assertDelegatedArtifactWrite('task-nested', foreign)).toThrow(/does not authorize/);
        expect(() => resolveDelegatedArtifactRead('task-nested', foreign)).toThrow(/ARTIFACT_SESSION_DENIED/);
      } finally {
        releaseNested();
      }
    } finally {
      releaseParent();
    }
  });
});
