import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, expect, it } from 'vitest';
import { readProjectDocument } from './ConversationDocumentReader';

const roots: string[] = [];
function project() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-document-'));
  roots.push(base);
  const root = path.join(base, 'project');
  fs.mkdirSync(path.join(root, 'docs', 'reports'), { recursive: true });
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(root, 'docs', 'reports', 'hair 报告.md'), '# Hair\n![before](../before.png)');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'plain');
  fs.writeFileSync(path.join(root, 'shot.png'), Buffer.from([0x89, 0x50]));
  fs.writeFileSync(path.join(root, 'latin1.md'), Buffer.from([0xe9, 0x74, 0xe9]));
  fs.writeFileSync(path.join(base, 'outside', 'secret.md'), 'secret');
  fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'link'), 'junction');
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('reads a project document by the reference an answer wrote, returning where it sits in the project', () => {
  const root = project();
  expect(readProjectDocument('docs/reports/hair%20%E6%8A%A5%E5%91%8A.md', root)).toEqual({
    path: 'docs/reports/hair 报告.md',
    text: '# Hair\n![before](../before.png)',
  });
  expect(readProjectDocument(path.join(root, 'notes.txt'), root).text).toBe('plain');
});

it.each([
  ['a path above the project', '../outside/secret.md', 'DOCUMENT_SCOPE_DENIED'],
  ['a symlink out of the project', 'link/secret.md', 'DOCUMENT_SCOPE_DENIED'],
  ['another scheme', 'file:///etc/hosts.md', 'DOCUMENT_SCOPE_DENIED'],
  ['a file that is not a document', 'shot.png', 'DOCUMENT_TYPE_DENIED'],
  ['text that is not UTF-8', 'latin1.md', 'DOCUMENT_TYPE_DENIED'],
  ['a missing file', 'docs/gone.md', 'DOCUMENT_NOT_FOUND'],
])('refuses %s', (_name, reference, code) => {
  expect(() => readProjectDocument(reference, project())).toThrow(expect.objectContaining({ code }));
});
