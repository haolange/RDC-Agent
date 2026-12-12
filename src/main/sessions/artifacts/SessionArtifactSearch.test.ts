import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StorageIo } from '../../runtime/StorageIo';
import { SessionArtifactResolver } from './SessionArtifactResolver';
import { resetSessionArtifactQuotaLedger } from './SessionArtifactQuota';
import { formatArtifactSearchReport } from './SessionArtifactTextSearch';

const roots: string[] = [];
afterEach(() => {
  resetSessionArtifactQuotaLedger();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-artifact-search-'));
  roots.push(root);
  const resolver = new SessionArtifactResolver({
    resolveSessionPath: (id) => (id === 'owner' ? root : null),
    io: new StorageIo(),
  });
  return resolver;
}

describe('multi-literal, multi-file artifact search', () => {
  it('groups two literals over three files and names every zero-match pair', () => {
    const resolver = fixture();
    const texts = [
      'alpha 0.5\nbeta resolved_event_id=7\nomega',
      'nothing here\nresolved_event_id=9',
      'alpha again, alpha twice',
    ];
    const uris = texts.map((text, index) => {
      const uri = `session://tool-outputs/f${index}.txt`;
      resolver.write('owner', uri, text);
      return uri;
    });
    const files = uris.map((uri) => {
      const read = resolver.read('owner', uri, { search: ['alpha', 'resolved_event_id'] });
      return { uri, hash: read.hash, notes: [], groups: read.searchGroups ?? [] };
    });
    expect(files.map((file) => file.groups.map((group) => group.totalMatches))).toEqual([
      [1, 1],
      [0, 1],
      [2, 0],
    ]);
    const report = formatArtifactSearchReport(files, 16_384);
    expect(report.truncated).toBe(false);
    expect(report.text).toContain(`0 matches: "alpha" in ${uris[1]}`);
    expect(report.text).toContain(`0 matches: "resolved_event_id" in ${uris[2]}`);
    expect(report.text).toContain(`"alpha" in ${uris[2]}: 2 matches`);
  });

  it('names the groups a byte budget cuts off with copyable single-search params', () => {
    const resolver = fixture();
    const uri = 'session://tool-outputs/big.txt';
    resolver.write(
      'owner',
      uri,
      Array.from({ length: 30 }, (_, index) => `hit ${index} ${'x'.repeat(100)}`).join('\n'),
    );
    const read = resolver.read('owner', uri, { search: ['hit', 'xx'] });
    const report = formatArtifactSearchReport(
      [{ uri, hash: read.hash, notes: [], groups: read.searchGroups ?? [] }],
      1700,
    );
    expect(report.truncated).toBe(true);
    expect(report.text).toContain(`{"uri":"${uri}","search":"xx"}`);
  });

  it('brings the lines around a match for contextLines, for one literal with its cursor intact', () => {
    const resolver = fixture();
    const uri = 'session://tool-outputs/ctx.txt';
    resolver.write('owner', uri, 'l1\nl2\nl3 needle\nl4\nl5\nl6');
    const single = resolver.read('owner', uri, { search: 'needle', contextLines: 2 });
    const body = JSON.parse(single.text ?? '') as { matches: Array<{ before: string[]; after: string[] }> };
    expect(body.matches[0]).toMatchObject({ before: ['l1', 'l2'], after: ['l4', 'l5'] });
    const grouped = resolver.read('owner', uri, { search: ['needle', 'l6'], contextLines: 2 });
    expect(grouped.searchGroups?.[0].matches[0]).toMatchObject({ before: ['l1', 'l2'], after: ['l4', 'l5'] });
    expect(grouped.searchGroups?.[1].matches[0]).toMatchObject({ before: ['l4', 'l5'], after: [] });
  });

  it('keeps single-literal paging by cursor unchanged', () => {
    const resolver = fixture();
    const uri = 'session://tool-outputs/page.txt';
    resolver.write('owner', uri, 'a\na\na');
    const first = resolver.read('owner', uri, { search: 'a', limit: 2 });
    expect(first.search).toMatchObject({ totalMatches: 3, returnedMatches: 2 });
    expect(first.next).toEqual({ offset: 3, column: 0 });
    const second = resolver.read('owner', uri, { search: 'a', limit: 2, ...first.next });
    expect(second.search).toMatchObject({ returnedMatches: 1 });
    expect(second.next).toBeUndefined();
  });
});
