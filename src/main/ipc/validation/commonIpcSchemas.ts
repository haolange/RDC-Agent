/**
 * Shared IPC arg schemas (empty arity and common ID helpers).
 */
import { z } from 'zod';
import { ipcId, ipcNonEmptyString } from './IpcPayloadGuard';

/** Zero-argument IPC channels — reject unexpected payloads. */
export const EmptyArgsSchema = z.tuple([]);
export const SessionIdArgsSchema = z.tuple([ipcId(128, 'sessionId')]);

export const ProjectIdArgsSchema = z.tuple([ipcId(128, 'projectId')]);

export const OptionalProjectIdArgsSchema = z.tuple([ipcId(128, 'projectId').optional()]);
export const FilePathSchema = ipcNonEmptyString(4096, 'path');
export const FilePathArraySchema = z.array(FilePathSchema).max(64, 'filePaths exceeds 64 items');
