import fs from 'fs';
import path from 'path';
import { AppError } from '@shared/errors/appError';
import { generateEventId, nowIso } from '@shared/utils/id';
import { runScopedStore } from '../sessions/store/RunScopedStore';
import { assertFileReadBoundary } from '../runtime/FileOperationBoundary';
import { inferAttachmentMimeType } from '../runtime/attachmentClassify';
import { sha256Hex } from '../runtime/contentHash';
import { safeResolvePath } from '../runtime/toolFiles';
import { toolFailure } from '../runtime/toolFailure';
import { artifactStore } from './ArtifactStore';
import type { ArtifactKind, ArtifactRecord } from './artifactRecord';
import type { AgentTool } from '../agent-runtime/agent/AgentTool';

const OUTPUT_KINDS: ArtifactKind[] = ['report', 'screenshot', 'trace', 'shader', 'log', 'data', 'note'];

interface OutputRegistrationParams {
  path: string;
  title?: string;
  kind?: ArtifactKind;
}

interface OutputRegistrationContext {
  sessionId: string | null | undefined;
  runId: string | null | undefined;
  projectRootPath: string | null | undefined;
}

const isInside = (rootPath: string, candidatePath: string): boolean => {
  const relative = path.relative(rootPath, candidatePath);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
};

const isProjectInput = (projectRootPath: string, sourcePath: string): boolean => {
  const inputsRoot = path.resolve(projectRootPath, '.rdc-agent', 'inputs');
  return sourcePath === inputsRoot || isInside(inputsRoot, sourcePath);
};

const readRequiredString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new AppError('TOOL_ARGUMENTS_INVALID', `${label} is required.`);
  return value.trim();
};

/**
 * Explicitly publishes a project file as a user-recognizable output of this run.
 * The tool copies the selected file into the run-owned artifact directory first;
 * it never scans workspace paths or treats an input attachment as output.
 */
export function createOutputRegistrationTool(
  context: OutputRegistrationContext,
): AgentTool<OutputRegistrationParams, { artifactId: string; path: string }> {
  return {
    name: 'output_register',
    label: 'Publish Output',
    description:
      'Publish one finished project file as a user-visible session output. Use only after creating the file; never publish inputs or plans.',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Project-relative path of the finished file to publish.' },
        title: { type: 'string', description: 'Optional user-facing file title.' },
        kind: { type: 'string', enum: OUTPUT_KINDS, description: 'Output category. Defaults to note.' },
      },
    },
    permissionHint: 'session_mutation',
    effects: { reads: ['path'] },
    spec: {
      isReadOnly: false,
      concurrency: 'exclusive',
      isDestructive: false,
      sideEffect: 'session',
      category: 'file',
      requiresApproval: false,
    },
    async execute(_toolCallId, params, signal) {
      signal?.throwIfAborted();
      const sessionId = context.sessionId;
      const runId = context.runId;
      const projectRootPath = context.projectRootPath;
      if (!sessionId || !runId || !projectRootPath) {
        return toolFailure(
          'TOOL_CONTEXT_MISSING',
          'A live session, run, and project are required to publish an output.',
        );
      }

      const requestedPath = readRequiredString(params.path, 'path');
      const root = path.resolve(projectRootPath);
      let sourcePath: string;
      try {
        // Rejects symlinks and junctions and re-checks the project boundary after realpath.
        sourcePath = safeResolvePath(requestedPath, root);
        assertFileReadBoundary(sourcePath);
      } catch {
        return toolFailure('OUTPUT_FILE_INVALID', 'Only regular files inside the active project can be published.');
      }
      if (isProjectInput(root, sourcePath)) {
        return toolFailure('OUTPUT_FILE_INVALID', 'Project inputs cannot be published as outputs.');
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(sourcePath);
      } catch {
        return toolFailure('OUTPUT_FILE_INVALID', `Output file does not exist: ${requestedPath}`);
      }
      if (!stat.isFile()) {
        return toolFailure('OUTPUT_FILE_INVALID', 'Only regular files can be published as outputs.');
      }

      const artifactId = generateEventId('output');
      const outputName = `${artifactId}-${path.basename(sourcePath)}`;
      const runRoot = runScopedStore.getRunRoot(sessionId, runId);
      const artifactsDir = path.resolve(runRoot, 'artifacts');
      fs.mkdirSync(artifactsDir, { recursive: true });
      if (fs.lstatSync(artifactsDir).isSymbolicLink()) {
        throw new AppError('SYMLINK_PATH_REJECTED', 'Artifact directory must not be a symbolic link.');
      }
      const realRunRoot = fs.realpathSync.native(runRoot);
      const realArtifactsDir = fs.realpathSync.native(artifactsDir);
      if (realArtifactsDir !== realRunRoot && !isInside(realRunRoot, realArtifactsDir)) {
        throw new AppError('ARTIFACT_PATH_ESCAPE', 'Artifact directory escaped owning run root.');
      }
      const targetPath = path.resolve(artifactsDir, outputName);
      if (!isInside(artifactsDir, targetPath)) {
        throw new AppError('ARTIFACT_PATH_ESCAPE', 'Output destination escaped artifact directory.');
      }
      const bytes = fs.readFileSync(sourcePath);
      const sha256 = sha256Hex(bytes);
      fs.writeFileSync(targetPath, bytes, { flag: 'wx' });

      const now = nowIso();
      const kind = OUTPUT_KINDS.includes(params.kind as ArtifactKind) ? (params.kind as ArtifactKind) : 'note';
      const artifact: ArtifactRecord = artifactStore.register(sessionId, runId, {
        artifactId,
        sessionId,
        runId,
        kind,
        title:
          typeof params.title === 'string' && params.title.trim() ? params.title.trim() : path.basename(sourcePath),
        filePath: targetPath,
        mimeType: inferAttachmentMimeType(sourcePath) ?? 'application/octet-stream',
        sizeBytes: bytes.byteLength,
        sha256,
        evidenceIds: [],
        metadata: { sourcePath },
        createdAt: now,
        updatedAt: now,
      });
      return {
        content: [{ type: 'text', text: `Published output: ${artifact.title}` }],
        details: { artifactId: artifact.artifactId, path: artifact.filePath },
      };
    },
  };
}
