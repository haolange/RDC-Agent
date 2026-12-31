import { describe, expect, it, vi } from 'vitest';
import { hashScopedResource } from './ScopedResourceResolver';
import { redactCredentialLikeText, redactedArgumentsPreview, redactSecretsDeep } from './secretRedaction';

vi.mock('./ScopedResourceResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ScopedResourceResolver')>();
  return { ...actual, hashScopedResource: vi.fn(actual.hashScopedResource) };
});

// Assembled at runtime so the repository never contains a token-shaped literal.
const repeat = (unit: string, count: number) => unit.repeat(count);
const githubClassic = `ghp_${repeat('A1b2', 9)}`;
const githubFineGrained = `github_pat_${repeat('Z9_y', 12)}`;
const awsKeyId = `AKIA${repeat('Q7', 8)}`;
const slackBot = `xoxb-${repeat('12ab', 6)}`;

describe('secret redaction', () => {
  it("keeps an image payload's dimensions while dropping its pixels", () => {
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.write('IHDR', 12, 'ascii');
    header.writeUInt32BE(800, 16);
    header.writeUInt32BE(600, 20);
    const data = header.toString('base64');
    expect(redactSecretsDeep([{ type: 'image', mimeType: 'image/png', data }]).value).toEqual([
      { type: 'image', mimeType: 'image/png', byteLength: data.length, width: 800, height: 600, redacted: true },
    ]);
  });

  it('hashes an image payload once per block and again only when the payload changes', () => {
    vi.mocked(hashScopedResource).mockClear();
    const image = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(4096) };
    const first = redactSecretsDeep([image]).redactions;
    expect(redactSecretsDeep([image]).redactions).toEqual(first);
    expect(vi.mocked(hashScopedResource)).toHaveBeenCalledTimes(1);
    image.data = 'B'.repeat(4096);
    expect(redactSecretsDeep([image]).redactions[0]?.hash).toBe(hashScopedResource(image.data));
    expect(redactSecretsDeep([image]).redactions[0]?.hash).not.toBe(first[0]?.hash);
  });

  it.each([
    ['a classic GitHub token', `push with ${githubClassic} please`],
    ['a fine-grained GitHub token', `token is ${githubFineGrained}`],
    ['an AWS access key id', `aws configure set ${awsKeyId}`],
    ['a Slack bot token', `SLACK=${slackBot}`],
    ['a session token assignment', 'session_token = abcdefgh12345678'],
    ['a PEM private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----'],
  ])('removes %s from text', (_label, text) => {
    const redacted = redactCredentialLikeText(text);
    expect(redacted).toContain('[REDACTED');
    for (const secret of [
      githubClassic,
      githubFineGrained,
      awsKeyId,
      slackBot,
      'abcdefgh12345678',
      'b3BlbnNzaC1rZXk',
    ]) {
      expect(redacted).not.toContain(secret);
    }
  });

  const value = repeat('Zq9x', 9);
  it.each([
    ['an npm token export', `export NPM_TOKEN=npm_${value}`],
    ['a Hugging Face token', `HF_TOKEN=hf_${value}`],
    ['a GitLab token', `GITLAB_TOKEN=glpat-${value}`],
    ['a bare npm token', `publish with npm_${value}`],
    ['an API token field', `API_TOKEN: ${value}`],
    ['a JSON password', `{"password":"${value}!"}`],
    ['a JSON environment token', `{"DEPLOY_TOKEN":"${value}"}`],
    ['a JSON api key', `{"api_key": "${value}"}`],
    ['a JSON basic authorization', `{"Authorization":"Basic ${value}"}`],
    ['a JSON password inside an encoded string', JSON.stringify(JSON.stringify({ password: value }))],
    ['an AWS secret access key', `aws_secret_access_key = ${value}`],
    ['a connection string password', `Server=db;Uid=bob;Pwd=${value};`],
    ['curl user credentials', `curl -s -u bob:${value} https://example.com`],
    ['quoted curl user credentials', `curl --user "bob:${value} tail" https://example.com`],
  ])('removes %s from text', (_label, text) => {
    const redacted = redactCredentialLikeText(text);
    expect(redacted).not.toContain(value);
    expect(redactCredentialLikeText(redacted)).toBe(redacted);
  });

  it('keeps encoded JSON parsable', () => {
    const redacted = redactCredentialLikeText(JSON.stringify({ password: `a"b${value}`, user: 'bob' }));
    expect(JSON.parse(redacted)).toEqual({ password: '[REDACTED]', user: 'bob' });
  });

  it.each([
    'max_tokens: 4096',
    'tokenCount = 123456789',
    '{"max_tokens":"4096","tokenCount":"123456789","eos_token_id":"2"}',
    'uint MAX_TOKENS = 4096; int next_token = readToken(stream);',
    'PWD=/home/user/project',
    'float4 hf_ComputeAmbient(float2 uv) // npm_config_cache',
    'sort -u a:b',
    '{"eos_token":"<|end_of_text|>","next_token":"identifier_name"}',
    '"password_policy": "rotate yearly"',
  ])('keeps ordinary text: %s', (text) => {
    expect(redactCredentialLikeText(text)).toBe(text);
  });

  it('redacts token-named fields without touching token counts', () => {
    const { value } = redactSecretsDeep({
      token: 'opaque',
      githubToken: 'opaque',
      usage: { inputTokens: 12, maxTokens: 400 },
    });
    expect(value).toEqual({
      token: '[REDACTED]',
      githubToken: '[REDACTED]',
      usage: { inputTokens: 12, maxTokens: 400 },
    });
  });

  it('previews any tool arguments through the same redaction', () => {
    const preview = redactedArgumentsPreview({
      command: `git push https://${githubClassic}@example.com/repo.git`,
      headers: { Authorization: 'Bearer abc' },
    });
    expect(preview).not.toContain(githubClassic);
    expect(preview).toContain('"Authorization":"[REDACTED]"');
    expect(redactedArgumentsPreview(undefined)).toBe('{}');
  });
});
