import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
// History keeps the names it was written with; `.qoder/` is the user's own wiki.
const EXEMPT = [
  '.qoder/',
  'CHANGELOG.md',
  'docs/product/acceptance-ledger.md',
  'docs/product/release-notes.md',
  'pnpm-lock.yaml',
  'scripts/check-identity.mjs',
];
// The product is GPU Agent and its CLI is GPU Tool. "rdc" survives only as the capture format.
const RETIRED = [
  /rdx-tools|`rdx`|bin\/rdx|RDX CLI/u,
  /rdc[-_ ](?:agent|tool)/iu,
  /RenderDoc Agent/u,
  /\brd\.[a-z_]+\.[a-z]/u,
];
const CAPTURE_FORMAT = /\.rdc\b|rdc_path|rdcPath|(?:open|select)RdcFiles|CAPTURE_REFERENCE_INVALID_RDC|hardcode[ds]?/gu;
const LEFTOVER = /(?<![A-Za-z])(?:rdc|RDC|Rdc)|[a-z]Rdc[A-Z]/u;

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter((file) => file && !EXEMPT.some((prefix) => file.startsWith(prefix)) && fs.existsSync(path.join(root, file)));
const failures = [];
for (const file of files) {
  if (LEFTOVER.test(file.replace(CAPTURE_FORMAT, ''))) failures.push(file);
  const bytes = fs.readFileSync(path.join(root, file));
  if (bytes.subarray(0, 8192).includes(0)) continue;
  bytes
    .toString('utf8')
    .split(/\r?\n/u)
    .forEach((line, index) => {
      const text = line.replace(CAPTURE_FORMAT, '');
      if (LEFTOVER.test(text) || RETIRED.some((pattern) => pattern.test(text))) failures.push(`${file}:${index + 1}`);
    });
}
if (failures.length) throw new Error(`Retired product identity:\n${failures.join('\n')}`);
console.log('[identity] GPU Agent identity passed');
