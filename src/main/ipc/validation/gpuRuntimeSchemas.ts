import { z } from 'zod';
import { CANONICAL_HOOK_EVENTS } from '@shared/types/gpuRuntime';
import { ipcNonEmptyString, ipcString } from './IpcPayloadGuard';

const ResourceScopeMutableSchema = z.enum(['user', 'project']);

const ScopedResourceKindSchema = z.enum(['agent', 'skill', 'mcp', 'hook', 'policy', 'knowledge', 'memory']);

const HookEventSchema = z.enum(CANONICAL_HOOK_EVENTS);

export const GpuRuntimeOverviewArgsSchema = z.tuple([ipcString(4096, 'projectRoot').optional()]);

export const ScopedResourceWriteArgsSchema = z.tuple([
  z
    .object({
      kind: ScopedResourceKindSchema,
      scope: ResourceScopeMutableSchema,
      id: ipcNonEmptyString(200, 'id'),
      content: ipcString(2_000_000, 'content'),
      projectRoot: ipcString(4096, 'projectRoot').optional(),
    })
    .strict(),
]);

export const ScopedResourceImportArgsSchema = z.tuple([
  z
    .object({
      kind: ScopedResourceKindSchema,
      scope: ResourceScopeMutableSchema,
      projectRoot: ipcString(4096, 'projectRoot').optional(),
    })
    .strict(),
]);

export const GpuRuntimeDeleteArgsSchema = z.tuple([
  ScopedResourceKindSchema,
  ResourceScopeMutableSchema,
  ipcNonEmptyString(200, 'id'),
  ipcString(4096, 'projectRoot').optional(),
]);

export const GpuRuntimeRevealArgsSchema = z.tuple([ipcNonEmptyString(4096, 'sourcePath')]);

export const GpuRuntimeTrustHookArgsSchema = z.tuple([
  // Omitted / null projectRoot is user-scope; a path is project-scope only.
  ipcString(4096, 'projectRoot').nullish(),
  ipcNonEmptyString(200, 'hookId'),
]);

export const GpuRuntimeRevokeHookArgsSchema = GpuRuntimeTrustHookArgsSchema;

export const GpuRuntimeTrustMcpArgsSchema = z.tuple([
  ipcNonEmptyString(4096, 'projectRoot'),
  ipcNonEmptyString(200, 'descriptorId'),
]);

export const GpuRuntimeRevokeMcpArgsSchema = GpuRuntimeTrustMcpArgsSchema;

export const GpuRuntimeTestHookArgsSchema = z.tuple([
  HookEventSchema,
  ipcString(4096, 'projectRoot').optional(),
  ipcString(200, 'hookId').optional(),
]);
