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
