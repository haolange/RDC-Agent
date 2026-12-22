import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '@shared/errors/appError';
import { copyFileTool } from '../agent-runtime/tools/file/CopyFileTool';
import { gitLogTool } from '../agent-runtime/tools/primitives/GitTool';
import { grepTool } from '../agent-runtime/tools/primitives/GrepTool';
import { readFileTool } from '../agent-runtime/tools/primitives/ReadFileTool';
import { toolErrorCode } from './toolFailure';
import type { AgentTool } from '../agent-runtime/agent/AgentTool';

const codeOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'no failure',
    (error: unknown) => toolErrorCode(error),
  );

describe('tool failure codes', () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'tool-failure-'));
    await writeFile(path.join(workspace, 'notes.txt'), 'text');
    await writeFile(path.join(workspace, 'blob.txt'), Buffer.from([0, 1, 2, 0, 255]));
  });
  afterEach(() => rm(workspace, { recursive: true, force: true }));

  const run = <P extends object>(tool: AgentTool<P>, params: P, signal?: AbortSignal) =>
    codeOf(
      (async () =>
        tool.execute('call', params, signal, undefined, {
          workspaceRoot: workspace,
          projectRootPath: workspace,
          projectId: null,
          sessionId: null,
        }))(),
    );

  it('names why a file tool could not do its work', async () => {
    expect(await run(readFileTool, { path: 'missing.txt' })).toBe('FILE_NOT_FOUND');
    expect(await run(readFileTool, { path: path.join(tmpdir(), 'elsewhere.txt') })).toBe('FILE_PATH_OUTSIDE_WORKSPACE');
    expect(await run(readFileTool, { path: 'blob.txt' })).toBe('FILE_NOT_TEXT');
    expect(await run(grepTool, { pattern: ' ' })).toBe('TOOL_ARGUMENTS_INVALID');
    expect(await run(copyFileTool, { source: 'notes.txt', destination: 'blob.txt' })).toBe('FILE_ALREADY_EXISTS');
    expect(await run(gitLogTool, {})).toBe('GIT_COMMAND_FAILED');
  });

  it('keeps a cancellation apart from a failure, and the code of the reason that stopped it', async () => {
    expect(await run(readFileTool, { path: 'notes.txt' }, AbortSignal.abort())).toBe('TOOL_CANCELLED');
    const limit = AbortSignal.abort(new AppError('POLICY_LIMIT_EXCEEDED', 'maxWallTimeMs'));
    expect(await run(readFileTool, { path: 'notes.txt' }, limit)).toBe('POLICY_LIMIT_EXCEEDED');
  });

  it('reads a system error by its errno and leaves anything else to the general failure', async () => {
    expect(await codeOf(readFile(workspace))).toBe('FILE_NOT_REGULAR');
    expect(await codeOf(access(path.join(workspace, 'notes.txt', 'child')))).toBe('FILE_NOT_FOUND');
    expect(await codeOf(promisify(execFile)(path.join(workspace, 'no-such-program')))).toBe('PROCESS_START_FAILED');
    expect(toolErrorCode(Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' }))).toBe(
      'TOOL_EXECUTION_FAILED',
    );
    expect(toolErrorCode('text')).toBe('TOOL_EXECUTION_FAILED');
  });
});
