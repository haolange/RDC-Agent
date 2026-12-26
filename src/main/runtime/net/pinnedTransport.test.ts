import * as http from 'node:http';
import { describe, expect, it } from 'vitest';
import { requestPinned } from './pinnedTransport';

describe('pinned HTTP transport', () => {
  it('connects to the pinned address while sending the original host', async () => {
    const server = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(request.headers.host);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP fixture.');
    try {
      // Transport-only fixture: the pin is supplied directly, no product DNS or address validation is bypassed.
      const response = await requestPinned(
        {
          href: `http://example.test:${address.port}/hello`,
          hostname: 'example.test',
          protocol: 'http:',
          port: String(address.port),
          pinnedAddress: '127.0.0.1',
          family: 4,
          pinnedAddresses: ['127.0.0.1'],
        },
        { maxResponseBytes: 64 },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(`example.test:${address.port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves bodyless responses and rejects invalid responses without escaping the promise', async () => {
    const server = http.createServer((request, response) => {
      response.writeHead(Number(request.url?.slice(1)), { 'x-test': 'ok' });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP fixture.');
    const read = (status: number, method = 'GET') =>
      requestPinned(
        {
          href: `http://example.test:${address.port}/${status}`,
          hostname: 'example.test',
          protocol: 'http:',
          port: String(address.port),
          pinnedAddress: '127.0.0.1',
          family: 4,
          pinnedAddresses: ['127.0.0.1'],
        },
        { method, maxResponseBytes: 64 },
      );
    try {
      for (const status of [204, 205, 304, 200]) {
        const response = await read(status, status === 200 ? 'HEAD' : 'GET');
        expect(response.status).toBe(status);
        expect(response.headers.get('x-test')).toBe('ok');
        expect(response.body).toBeNull();
      }
      await expect(read(600)).rejects.toThrow(/status/i);
      expect((await read(200)).body).not.toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts a chunked response before accumulating bytes beyond the caller limit', async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('x'.repeat(1024 * 1024));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP fixture.');
    try {
      // Transport-only fixture: no product DNS or public-address validation is bypassed.
      await expect(
        requestPinned(
          {
            href: `http://example.test:${address.port}/large`,
            hostname: 'example.test',
            protocol: 'http:',
            port: String(address.port),
            pinnedAddress: '127.0.0.1',
            family: 4,
            pinnedAddresses: ['127.0.0.1'],
          },
          { maxResponseBytes: 64 },
        ),
      ).rejects.toThrow(/64 byte source limit/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
