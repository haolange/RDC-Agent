/**
 * A disposable Browser QA instance for scripts: no GPU_AGENT_USER_DATA, so the launcher creates a temporary userData
 * and the main process keeps the user resource root inside it. The machine's real userData and ~/.gpu-agent stay
 * untouched. On Linux without a display, run the script under xvfb-run.
 */
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const QA_URL = /Browser app session:\s*(https?:\/\/127\.0\.0\.1:\d+\/qa(?:\?qaBootstrap=[^\s]+)?)/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts an instance and waits until its bridge answers; `dispose` stops it and removes its userData. */
export async function startDisposableInstance({ env = {}, timeoutMs = 120_000, onLine = () => {} } = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.GPU_AGENT_USER_DATA;
  delete childEnv.GPU_AGENT_USE_CANONICAL_USERDATA;
  const child = spawn(process.execPath, [path.join(repoRoot, 'scripts/launch-gpu-agent.mjs'), '--mode', 'browser'], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    // On POSIX the launcher leads its own process group, so stopping it also reaps Electron.
    detached: process.platform !== 'win32',
  });
  let qaUrl = null;
  let identity = null;
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      onLine(line);
      qaUrl = QA_URL.exec(line)?.[1] ?? qaUrl;
      const startup = /Startup identity: (\{.*\})/.exec(line);
      if (startup) identity = JSON.parse(startup[1]);
    });
  }
  const dispose = async () => {
    await stopChildTree(child);
    if (identity) await removeUserData(identity.userData);
  };
  const deadline = Date.now() + timeoutMs;
  while (!(qaUrl && identity)) {
    if (child.exitCode !== null || Date.now() >= deadline) {
      const reason = child.exitCode === null ? `did not start within ${timeoutMs}ms` : `exited (${child.exitCode})`;
      await dispose();
      throw new Error(`start:agent-browser ${reason}`);
    }
    await sleep(250);
  }
  return { qaUrl, identity, dispose };
}

/** Consumes the single-use bootstrap URL; the returned function calls one renderer API channel. */
export async function connectBridge(qaUrl) {
  const { origin } = new URL(qaUrl);
  const entry = await fetch(qaUrl, { redirect: 'manual' });
  const cookie = entry.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error(`the QA bridge issued no session (HTTP ${entry.status})`);
  return async (channel, ...args) => {
    const response = await fetch(`${origin}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
      body: JSON.stringify({ channel, args }),
    });
    const payload = await response.json();
    if (!payload.success) throw new Error(`${channel}: ${payload.error ?? `HTTP ${response.status}`}`);
    return payload.result;
  };
}

async function stopChildTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null) return;
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      killer.once('error', () => resolve());
      killer.once('exit', () => resolve());
    });
    return;
  }
  // The launcher may already have exited while Electron in its group still runs.
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
  };
  const groupAlive = () => {
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  };
  signalGroup('SIGTERM');
  const deadline = Date.now() + 5_000;
  while (groupAlive() && Date.now() < deadline) await sleep(100);
  if (groupAlive()) signalGroup('SIGKILL');
}

/** A killed instance cannot remove its own userData; only a directory the launcher created is removed. */
async function removeUserData(userData) {
  const target = path.resolve(userData);
  if (!target.startsWith(path.join(path.resolve(tmpdir()), 'gpu-agent', 'qa-')))
    throw new Error(`refusing to remove unexpected userData: ${target}`);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 19) throw error;
      await sleep(100);
    }
  }
}
