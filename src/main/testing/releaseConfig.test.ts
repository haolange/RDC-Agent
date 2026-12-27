import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../../..');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };

function check(ref = '') {
  const result = spawnSync(process.execPath, ['scripts/check-release-config.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REF: ref,
      WIN_CSC_LINK: '',
      WIN_CSC_KEY_PASSWORD: '',
      CSC_LINK: '',
      CSC_KEY_PASSWORD: '',
    },
  });
  if (result.error) throw result.error;
  return result;
}

describe('release version boundary', () => {
  it('allows an unsigned local pack', () => expect(check().status).toBe(0));
  it('allows an unsigned stable release with a matching tag', () => {
    expect(check(`refs/tags/v${version}`).status).toBe(0);
  });
  it('rejects a release tag that does not match the package version', () => {
    const result = check('refs/tags/v99.0.0');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Release tag must match package.json');
  });
  it('rejects a prerelease tag', () => {
    expect(check(`refs/tags/v${version}-rc.1`).status).toBe(1);
  });
});
