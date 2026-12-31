#!/usr/bin/env node
/**
 * Browser QA smoke (debug-only). Not part of default release pack.
 *
 * Usage:
 *   1) pnpm run start:agent-browser   # leave running
 *   2) pnpm run smoke:agent-browser
 *
 * Optional env:
 *   GPU_AGENT_SMOKE_BRIDGE_URL=http://127.0.0.1:5127
 *   GPU_AGENT_SMOKE_START=1  — spawn start:agent-browser and wait for /qa log line
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDisposableInstance } from './lib/disposableInstance.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const DEFAULT_BASE = process.env.GPU_AGENT_SMOKE_BRIDGE_URL?.trim() || 'http://127.0.0.1:5127';
const START = process.env.GPU_AGENT_SMOKE_START === '1';
const TIMEOUT_MS = Number(process.env.GPU_AGENT_SMOKE_TIMEOUT_MS || 120_000);

function fail(message) {
  console.error(`[smoke:agent-browser] ${message}`);
  process.exitCode = 1;
}

function ok(message) {
  console.log(`[smoke:agent-browser] ${message}`);
}

async function fetchRaw(url, init = {}) {
  const response = await fetch(url, { redirect: 'manual', ...init });
  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();
  return { response, contentType, text };
}

async function assertQaSurface(baseUrl, qaUrl) {
  const qa = await fetchRaw(qaUrl);
  if (qa.response.status !== 302) {
    fail(`GET /qa expected 302, got ${qa.response.status}`);
    return null;
  }
  const setCookie = qa.response.headers.get('set-cookie') || '';
  const bridgeAddress = new URL(baseUrl);
  const port = bridgeAddress.port || (bridgeAddress.protocol === 'https:' ? '443' : '80');
  if (!setCookie.startsWith(`gpuBridgeToken-${port}=`)) {
    fail('GET /qa missing the auth cookie for this bridge port');
    return null;
  }
  ok('GET /qa → 302 + Set-Cookie');

  const cookie = setCookie.split(';')[0] || '';
  const location = qa.response.headers.get('location') || '/app';
  const appUrl = new URL(location, baseUrl).toString();
  const app = await fetchRaw(appUrl, { headers: { Cookie: cookie } });
  if (app.response.status !== 200 || !/text\/html/i.test(app.contentType)) {
    fail(`GET /app with cookie expected HTML 200, got ${app.response.status} ${app.contentType}`);
    return null;
  }
  if (app.text.trimStart().startsWith('{')) {
    fail('GET /app returned JSON instead of HTML (auth failed / white screen)');
    return null;
  }
  ok('GET /app with cookie → HTML');

  const unauth = await fetchRaw(`${baseUrl}/app`);
  if (unauth.response.status !== 401 || !/application\/json/i.test(unauth.contentType)) {
    fail(`GET /app without auth expected 401 JSON, got ${unauth.response.status} ${unauth.contentType}`);
    return null;
  }
  ok('GET /app without auth → 401 JSON');

  const origin = new URL(baseUrl).origin;
  const invokeNoOrigin = await fetchRaw(`${baseUrl}/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
    },
    body: JSON.stringify({ channel: 'app:getMeta', args: [] }),
  });
  if (invokeNoOrigin.response.status !== 401) {
    fail(
      `POST /invoke without Origin expected 401, got ${invokeNoOrigin.response.status}: ${invokeNoOrigin.text.slice(0, 200)}`,
    );
    return null;
  }
  ok('POST /invoke cookie without Origin → 401');

  const eventsNoOrigin = await fetchRaw(`${baseUrl}/events`, {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  if (eventsNoOrigin.response.status !== 401) {
    fail(
      `POST /events without Origin expected 401, got ${eventsNoOrigin.response.status}: ${eventsNoOrigin.text.slice(0, 200)}`,
    );
    return null;
  }
  ok('POST /events cookie without Origin → 401');

  const eventsEvilOrigin = await fetchRaw(`${baseUrl}/events`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      Origin: 'http://evil.example',
    },
  });
  if (eventsEvilOrigin.response.status !== 401 && eventsEvilOrigin.response.status !== 403) {
    fail(
      `POST /events foreign Origin expected 401/403, got ${eventsEvilOrigin.response.status}: ${eventsEvilOrigin.text.slice(0, 200)}`,
    );
    return null;
  }
  ok('POST /events cookie + foreign Origin → denied');

  const invoke = await fetchRaw(`${baseUrl}/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      Origin: origin,
    },
    body: JSON.stringify({ channel: 'app:getMeta', args: [] }),
  });
  if (invoke.response.status !== 200) {
    fail(`POST /invoke app:getMeta expected 200, got ${invoke.response.status}: ${invoke.text.slice(0, 200)}`);
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(invoke.text);
  } catch {
    fail('POST /invoke response is not JSON');
    return null;
  }
  if (payload?.success === false) {
    fail(`POST /invoke failed: ${payload.error || invoke.text.slice(0, 200)}`);
    return null;
  }
  const expectedVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  if (payload?.result?.version !== expectedVersion) {
    fail(`Product version mismatch: expected ${expectedVersion}, received ${String(payload?.result?.version)}`);
    return null;
  }
  ok('POST /invoke app:getMeta → correct product version');
  return true;
}

async function main() {
  let instance = null;
  let baseUrl = DEFAULT_BASE.replace(/\/$/, '');
  let qaUrl = process.env.GPU_AGENT_SMOKE_QA_URL?.trim() || `${baseUrl}/qa`;

  try {
    if (START) {
      instance = await startDisposableInstance({ timeoutMs: TIMEOUT_MS, onLine: (line) => console.log(line) });
      qaUrl = instance.qaUrl;
      baseUrl = new URL(qaUrl).origin;
      const smokeUserData = instance.identity.userData;
      const lockPath = path.join(smokeUserData, 'instance.lock');
      if (!existsSync(lockPath)) {
        fail(`Disposable userData was not activated: ${lockPath}`);
        return;
      }
      const lockOwner = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (lockOwner?.mode !== 'browser') {
        fail(`Disposable userData lock has unexpected owner mode: ${String(lockOwner?.mode)}`);
        return;
      }
      const userResources = path.resolve(instance.identity.userResources ?? '');
      if (!userResources.startsWith(`${path.resolve(smokeUserData)}${path.sep}`)) {
        fail(`User resources escaped the disposable userData: ${userResources}`);
        return;
      }
      ok('Disposable Browser QA → own userData, user resources inside it, active browser instance.lock');
    } else {
      try {
        const probe = await fetch(qaUrl, { redirect: 'manual' });
        if (probe.status !== 302 && probe.status !== 401 && probe.status !== 200) {
          fail(
            `Bridge not reachable at ${qaUrl} (status ${probe.status}). Start with pnpm run start:agent-browser and use its bootstrap URL, or set GPU_AGENT_SMOKE_START=1.`,
          );
          return;
        }
      } catch (error) {
        fail(
          `Bridge not reachable at ${baseUrl}: ${error instanceof Error ? error.message : String(error)}. Start with pnpm run start:agent-browser, or set GPU_AGENT_SMOKE_START=1.`,
        );
        return;
      }
    }

    const passed = await assertQaSurface(baseUrl, qaUrl);
    if (passed) {
      ok(`PASS (${baseUrl})`);
    }
  } finally {
    await instance?.dispose();
  }
}

await main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
if (process.exitCode) process.exit(process.exitCode);
