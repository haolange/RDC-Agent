import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  register: vi.fn((_: string, __: string, record: { filePath: string }) => record),
  runRoot: '',
}));

vi.mock('./ArtifactStore', () => ({ artifactStore: { register: mocks.register } }));
vi.mock('../sessions/store/RunScopedStore', () => ({
  runScopedStore: { getRunRoot: () => mocks.runRoot },
}));

import { createOutputRegistrationTool } from './OutputRegistrationTool';

describe('OutputRegistrationTool', () => {
  let root = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-output-register-'));
    mocks.runRoot = path.join(root, '.state', 'run');
    mocks.register.mockClear();
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const tool = () =>
    createOutputRegistrationTool({
      sessionId: 'session-a',
      runId: 'run-a',
      projectRootPath: root,
    });

  it('copies an explicit project file into the owning run and registers it', async () => {
    fs.writeFileSync(path.join(root, 'report.md'), '# report');

    const registeredTool = tool();
    expect(registeredTool.spec.sideEffect).toBe('session');
    const result = await registeredTool.execute('call-a', {
      path: 'report.md',
      title: 'Capture report',
      kind: 'report',
    });

    expect(result.isError).not.toBe(true);
    const registered = String(result.details?.path);
    expect(registered).toContain(path.join('.state', 'run', 'artifacts'));
    expect(fs.readFileSync(registered, 'utf8')).toBe('# report');
    expect(mocks.register).toHaveBeenCalledWith(
      'session-a',
      'run-a',
      expect.objectContaining({
        title: 'Capture report',
        kind: 'report',
        mimeType: 'text/markdown',
        sizeBytes: 8,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
  });

  it('rejects inputs and paths outside the active project', async () => {
    fs.mkdirSync(path.join(root, '.rdc-agent', 'inputs'), { recursive: true });
    fs.writeFileSync(path.join(root, '.rdc-agent', 'inputs', 'capture.rdc'), 'capture');

    await expect(tool().execute('input', { path: '.rdc-agent/inputs/capture.rdc' })).resolves.toMatchObject({
      isError: true,
    });
    await expect(tool().execute('escape', { path: '../outside.md' })).resolves.toMatchObject({ isError: true });
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it('refuses a project link that points at a file outside the project when the platform can create it', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-output-outside-'));
    fs.writeFileSync(path.join(outside, 'credentials'), 'secret');
    try {
      fs.symlinkSync(path.join(outside, 'credentials'), path.join(root, 'report.md'));
    } catch {
      fs.rmSync(outside, { recursive: true, force: true });
      return;
    }
    await expect(tool().execute('linked', { path: 'report.md' })).resolves.toMatchObject({ isError: true });
    expect(mocks.register).not.toHaveBeenCalled();
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
