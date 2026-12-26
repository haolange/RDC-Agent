import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { resolveFaviconDataUrl } from './FaviconResolveService';
import { fetchRemoteImage } from './RemoteImageService';

const root = mkdtempSync(join(tmpdir(), 'empty-icon-'));
const fetchPublic = vi.hoisted(() => vi.fn());
vi.mock('../runtime/net/publicEgress', () => ({ fetchPublic }));
vi.mock('../runtime/AppPathService', () => ({ appPathService: { getAppStatePaths: () => ({ appStateRoot: root }) } }));

it('tries the next favicon after no content and reports a missing remote image as unavailable', async () => {
  try {
    const empty = { response: new Response(null, { status: 204 }) };
    fetchPublic
      .mockResolvedValue(empty)
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({
        response: new Response(new Uint8Array([0, 0, 1, 0]), { headers: { 'content-type': 'image/x-icon' } }),
      });
    expect(await resolveFaviconDataUrl('example.com')).toMatchObject({
      dataUrl: expect.stringContaining('data:image/x-icon'),
    });
    expect(await resolveFaviconDataUrl('empty.example.com')).toEqual({ dataUrl: null });
    expect(await fetchRemoteImage('https://example.com/a.png')).toEqual({
      dataUrl: null,
      error: 'REMOTE_IMAGE_UNAVAILABLE',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
