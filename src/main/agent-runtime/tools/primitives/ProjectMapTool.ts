/**
 * project_map: read-only queries over the source index of the open project. The text answers the model; the same
 * result is `structuredData`, which a tool_script program reads as `data`.
 */

import { z } from 'zod';
import { toolErrorCode, toolFailure } from '../../../runtime/toolFailure';
import { locateInProject, type LocateResult } from '../../../project-intelligence/gpuProjectModel';
import { projectIndexService, type ProjectIndexService } from '../../../project-intelligence/ProjectIndexService';
import {
  findInProject,
  projectOverview,
  type ProjectFindHit,
  type ProjectOverview,
} from '../../../project-intelligence/projectQueries';
import { PROJECT_FILE_KINDS, type ProjectIndex } from '../../../project-intelligence/projectIndexSchema';
import type { AgentTool, AgentToolResult } from '../../agent/AgentTool';

const name = z.string().trim().min(1).max(512);
/** Capture facts are passed on as they were read: a stripped shader has no debug files, which is an empty list. */
const names = z.array(name).max(64);
const sha256 = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(sha256:)?[a-f0-9]{64}$/, 'expected a SHA-256 hex digest')
  .transform((value) => value.replace(/^sha256:/, ''));

const ProjectMapArgsSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('overview') }).strict(),
  z
    .object({
      action: z.literal('find'),
      query: name,
      kind: z.enum(PROJECT_FILE_KINDS).optional(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(100).default(20),
    })
    .strict(),
  z
    .object({
      action: z.literal('locate'),
      entryPoint: name.optional(),
      debugFiles: names.optional(),
      sourceHashes: z.array(sha256).max(64).optional(),
      sourceTexts: z.array(z.string().min(1).max(500_000)).max(16).optional(),
      resourceNames: names.optional(),
      passNames: names.optional(),
      shaderFingerprint: name.optional(),
    })
    .strict(),
]);

type ProjectMapArgs = z.infer<typeof ProjectMapArgsSchema>;

const FINGERPRINT_NOTE =
  'A shader fingerprint identifies compiled bytecode, which no source file carries; it was not used here. ' +
  'knowledge_search with shaderFingerprints finds earlier cases of the same shader.';

const partialLine = (missing: readonly string[]) => `partial index: ${missing.join('; ')}`;

function overviewText(overview: ProjectOverview): string {
  const { counts, skipped, totals, missing } = overview;
  const more = (total: number, shown: number) => (total > shown ? ` (${shown} of ${total})` : '');
  const excluded = (['symlinks', 'protected'] as const).filter((key) => skipped[key] > 0);
  const ignored = Object.entries(skipped.ignoredDirectories).map(([directory, count]) => `${directory} x${count}`);
  return [
    `files: ${PROJECT_FILE_KINDS.map((kind) => `${counts[kind]} ${kind}`).join(', ')}; ${overview.gpuLabels} GPU debug labels`,
    `build entries${more(totals.builds, overview.builds.length)}:`,
    ...overview.builds.map((build) => `  ${build.system}\t${build.path}`),
    `documents${more(totals.documents, overview.documents.length)}:`,
    ...overview.documents.map((doc) => `  ${doc.path}${doc.title ? `\t${doc.title}` : ''}`),
    `shader directories${more(totals.shaderDirectories, overview.shaderDirectories.length)}:`,
    ...overview.shaderDirectories.map((directory) => `  ${directory.path}\t${directory.files}`),
    missing.length ? partialLine(missing) : 'left out: nothing',
    ...(excluded.length ? [`not followed or read: ${excluded.map((key) => `${skipped[key]} ${key}`).join(', ')}`] : []),
    ...(ignored.length ? [`ignored directories: ${ignored.join(', ')}`] : []),
  ].join('\n');
}

const findLine = (hit: ProjectFindHit) =>
  `${hit.path}${hit.line ? `:${hit.line}` : ''}\t${hit.type ? `${hit.type} ${hit.name}` : hit.kind}`;

function locateText(result: LocateResult, identified: boolean): string {
  const head = !identified
    ? 'unresolved: every identifier in the request is empty.'
    : result.certainty === 'unresolved'
      ? `unresolved: nothing in the ${result.partial ? 'indexed files' : 'project'} matches these identifiers.`
      : `${result.certainty}: ${result.total} matching file(s)${result.total > result.candidates.length ? `, ${result.candidates.length} shown` : ''}`;
  return [
    head,
    ...result.candidates.map(
      (candidate, index) =>
        `${index + 1}. [${candidate.certainty}] ${candidate.path}${candidate.line ? `:${candidate.line}` : ''} — ${candidate.evidence.join('; ')}`,
    ),
    ...result.notes,
  ].join('\n');
}

function answer(args: ProjectMapArgs, index: ProjectIndex): { text: string; data: object } {
  if (args.action === 'overview') {
    const overview = projectOverview(index);
    return { text: overviewText(overview), data: overview };
  }
  if (args.action === 'find') {
    const found = findInProject(index, args);
    const nextOffset = args.offset + found.hits.length;
    const more = nextOffset < found.total ? nextOffset : undefined;
    const head = `${found.total} match(es)${more !== undefined ? `, next offset ${more}` : ''}`;
    return {
      text: [head, ...found.hits.map(findLine), ...(found.partial ? [partialLine(found.missing)] : [])].join('\n'),
      data: { ...found, ...(more !== undefined ? { nextOffset: more } : {}) },
    };
  }
  const result = locateInProject(index, args);
  if (args.shaderFingerprint) result.notes.push(FINGERPRINT_NOTE);
  const { action: _action, ...identifiers } = args;
  const identified = Object.values(identifiers).some((value) => value.length > 0);
  return { text: locateText(result, identified), data: result };
}

export function createProjectMapTool(service: ProjectIndexService = projectIndexService): AgentTool {
  return {
    name: 'project_map',
    label: 'Project Map',
    description:
      'Read-only index of the open project: shader, source, document, skill and build files. ' +
      'overview: what the project contains and what was left out. find: search paths, symbols, GPU debug labels and headings. ' +
      'locate: map capture facts (entry point, debug source file names, embedded source text or hash, resource and pass names) ' +
      'to source files with a certainty of exact, derived, inferred or unresolved. Facts are extracted by pattern matching; ' +
      'read the file before relying on a candidate. In a script `data` is, for find, ' +
      '{ hits[{ path, kind, line, type, name }], total, nextOffset }, for locate, ' +
      '{ certainty, candidates[{ path, line, certainty, evidence[] }], total, notes[] }; both add partial.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['overview', 'find', 'locate'] },
        query: { type: 'string', description: 'find: space-separated terms.' },
        kind: { type: 'string', enum: [...PROJECT_FILE_KINDS], description: 'find: only this kind of file.' },
        offset: { type: 'integer', minimum: 0, description: 'find: paging offset.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'find: page size.' },
        entryPoint: { type: 'string', description: 'locate: shader entry point.' },
        debugFiles: { type: 'array', items: { type: 'string' }, description: 'locate: debug source file names.' },
        sourceHashes: { type: 'array', items: { type: 'string' }, description: 'locate: SHA-256 of embedded source.' },
        sourceTexts: { type: 'array', items: { type: 'string' }, description: 'locate: embedded source, verbatim.' },
        resourceNames: { type: 'array', items: { type: 'string' }, description: 'locate: declared resource names.' },
        passNames: { type: 'array', items: { type: 'string' }, description: 'locate: pass or marker names.' },
        shaderFingerprint: { type: 'string', description: 'locate: compiled shader fingerprint.' },
      },
      required: ['action'],
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'none',
      category: 'search',
      requiresApproval: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, context): Promise<AgentToolResult> {
      const parsed = ProjectMapArgsSchema.safeParse(params);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`);
        return toolFailure('TOOL_ARGUMENTS_INVALID', `project_map arguments are invalid. ${issues.join('; ')}`);
      }
      const args = parsed.data;
      if (args.action === 'locate' && Object.keys(args).length === 1) {
        return toolFailure('TOOL_ARGUMENTS_INVALID', 'project_map locate needs at least one identifier.');
      }
      if (!context?.projectRootPath) {
        return toolFailure('AGENT_PROJECT_ROOT_REQUIRED', 'project_map needs an open project.');
      }
      try {
        const index = await service.get(context.projectRootPath, signal);
        const { text, data } = answer(args, index);
        return {
          content: [{ type: 'text', text }],
          isError: false,
          details: { action: args.action, files: index.files.length },
          structuredData: data,
        };
      } catch (error) {
        return toolFailure(
          toolErrorCode(error),
          `project_map failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

export const projectMapTool = createProjectMapTool();
