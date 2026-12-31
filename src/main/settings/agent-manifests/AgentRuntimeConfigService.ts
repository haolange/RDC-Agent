import fs from 'fs';
import path from 'path';
import YAML from 'yaml';
import { z } from 'zod';
import { MCP_TRANSPORTS } from '@shared/types/mcp';
import { TOP_LEVEL_AGENT_IDS } from '@shared/types/agent';
import { isSkillVisibleToProfile } from '@shared/constants/canonicalSkills';
import { deepFreeze } from '@shared/utils/deepFreeze';
import { rejectGpuOperationReferences } from '../../runtime/gpuOperationReferences';
import { appPathService } from '../../runtime/AppPathService';
import { fileStamp, StampedValue } from '../../runtime/externalInput';
import { scopedResourceResolver } from '../../runtime/ScopedResourceResolver';
import {
  mcpDescriptorHash,
  mcpTrustService,
  mcpUntrustedReason,
  projectOverridesUserExecutable,
} from '../settings-core/McpTrustService';
import type { MCPTransport } from './agentRuntimeTypes';
import type { SkillMetadata, SkillSelectionProjection } from '@shared/types/gpuRuntime';
import type { ScopedResourceCandidate } from '../../runtime/scopedResourceTypes';
import type { SkillLoadResult } from './agentRuntimeTypes';
import type { AgentRuntimeMcpDescriptor, AgentRuntimeSkillDescriptor } from './agentRuntimeTypes';

const toRuntimeId = (value: string, fallback = 'custom'): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;

/** A user or project MCP descriptor file; fields this app does not read pass through as written. */
const McpDescriptorFileSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    description: z.string(),
    // Checked against the supported transports when the descriptor is loaded; an unsupported one is listed as blocked.
    transport: z.unknown().optional(),
    enabledByDefault: z.boolean().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

/** A file that is not JSON or not a descriptor names no server, so it is not loaded as one. */
const readMcpDescriptorFile = (filePath: string): z.infer<typeof McpDescriptorFileSchema> | null => {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  const descriptor = McpDescriptorFileSchema.safeParse(value);
  return descriptor.success ? descriptor.data : null;
};

type SkillScope = 'builtin' | 'user' | 'project';

const parseSkill = (skillDir: string, scope: SkillScope): SkillLoadResult | null => {
  const sourcePath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(sourcePath)) return null;
  const raw = fs.readFileSync(sourcePath, 'utf8').replace(/^\uFEFF/u, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  const frontmatter = match ? (YAML.parse(match[1]) as Record<string, unknown>) : {};
  const id = toRuntimeId(path.basename(skillDir), 'skill');
  rejectGpuOperationReferences('skill', sourcePath, frontmatter);
  const name = typeof frontmatter.name === 'string' && frontmatter.name.trim() ? frontmatter.name.trim() : id;
  const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  const allowedTools = Array.isArray(frontmatter['allowed-tools'])
    ? frontmatter['allowed-tools']
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  const audience = Array.isArray(frontmatter.audience)
    ? frontmatter.audience
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  const mission = frontmatter['investigation-mission'];
  const investigationMission =
    mission === 'debugger' || mission === 'analyzer' || mission === 'optimizer' ? mission : undefined;
  const instructions = (match ? match[2] : raw).trim();
  return {
    id,
    name,
    description,
    allowedTools,
    ...(audience.length > 0 ? { audience } : {}),
    ...(investigationMission ? { investigationMission } : {}),
    scope,
    sourcePath,
    sourceHash: '',
    effectiveStatus: 'effective',
    instructions,
    ...(fs.existsSync(path.join(skillDir, 'references')) ? { referencesPath: path.join(skillDir, 'references') } : {}),
    ...(fs.existsSync(path.join(skillDir, 'scripts')) ? { scriptsPath: path.join(skillDir, 'scripts') } : {}),
    ...(fs.existsSync(path.join(skillDir, 'assets')) ? { assetsPath: path.join(skillDir, 'assets') } : {}),
  };
};

/**
 * Each skill directory with the stamp of its `SKILL.md` and of the directory itself (whose stamp moves when
 * `references/`, `scripts/` or `assets/` appear or go), or `-` when the root does not exist.
 */
function skillRootStamp(root: string): string {
  let names: string[];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '-';
    throw error;
  }
  return names
    .map((name) => {
      const skillDir = path.join(root, name);
      return `${name}=${fileStamp(path.join(skillDir, 'SKILL.md'))}/${fileStamp(skillDir)}`;
    })
    .join('|');
}

export class AgentRuntimeConfigService {
  /**
   * The resolved skills of each user and project root. A turn resolves skills several times (catalog, each loaded
   * method, closing review, every subagent); the files are parsed and hashed again only when their stamp moved, which
   * every read checks, so an edit is picked up as soon as before.
   */
  private readonly skills = new Map<string, StampedValue<readonly SkillLoadResult[]>>();

  private templateRoot(): string {
    return appPathService.getBuiltinAgentRuntimeRoot();
  }

  ensureScaffold(): void {
    appPathService.initializeRuntime();
  }

  listSkills(projectRoot?: string, viewerAgentId?: string): AgentRuntimeSkillDescriptor[] {
    return this.resolveSkills(projectRoot, viewerAgentId).map((skill) => ({
      id: skill.id,
      name: skill.name,
      label: skill.name,
      description: skill.description,
      source: skill.scope,
      enabledByDefault: true,
      path: skill.sourcePath,
      parameters: {
        allowedTools: skill.allowedTools,
        effectiveStatus: skill.effectiveStatus,
        sourceHash: skill.sourceHash,
      },
    }));
  }

  listSkillMetadata(projectRoot?: string, viewerAgentId?: string): SkillMetadata[] {
    return this.resolveSkills(projectRoot, viewerAgentId).map(
      ({
        instructions: _instructions,
        referencesPath: _references,
        scriptsPath: _scripts,
        assetsPath: _assets,
        ...metadata
      }) => metadata,
    );
  }

  /** Authoring projection only; runtime discovery/loading retains its fail-closed behavior. */
  getSkillSelection(projectRoot?: string): SkillSelectionProjection {
    try {
      return {
        status: 'ready',
        options: this.listSkillMetadata(projectRoot).map((skill) => ({
          ...skill,
          unavailableToAgentIds: TOP_LEVEL_AGENT_IDS.filter(
            (id) => !isSkillVisibleToProfile(id, skill.id, skill.audience),
          ),
        })),
      };
    } catch (error) {
      return {
        status: 'error',
        options: [],
        error: {
          code: 'SKILL_CATALOG_READ_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  loadSkill(id: string, projectRoot?: string, viewerAgentId?: string): SkillLoadResult | null {
    return (
      this.resolveSkills(projectRoot, viewerAgentId).find((skill) => skill.id === toRuntimeId(id, 'skill')) ?? null
    );
  }

  private resolveSkills(projectRoot?: string, viewerAgentId?: string): readonly SkillLoadResult[] {
    this.ensureScaffold();
    const roots: Array<{ root: string; scope: SkillScope }> = [
      { root: path.join(this.templateRoot(), 'skills'), scope: 'builtin' },
      { root: appPathService.getUserResourcePaths().skillsPath, scope: 'user' },
      ...(projectRoot
        ? [{ root: appPathService.getProjectResourcePaths(projectRoot).skillsPath, scope: 'project' as const }]
        : []),
    ];
    const key = JSON.stringify(roots.map(({ root }) => root));
    let value = this.skills.get(key);
    if (!value) {
      value = new StampedValue(
        () => roots.map(({ root }) => skillRootStamp(root)).join('#'),
        () => deepFreeze(this.readSkills(roots)),
      );
      this.skills.set(key, value);
    }
    value.revalidate();
    const resolved = value.get();
    if (!viewerAgentId) return resolved;
    return resolved.filter((skill) => isSkillVisibleToProfile(viewerAgentId, skill.id, skill.audience));
  }

  private readSkills(roots: ReadonlyArray<{ root: string; scope: SkillScope }>): SkillLoadResult[] {
    const candidates: Array<ScopedResourceCandidate<SkillLoadResult>> = [];
    for (const { root, scope } of roots) {
      if (!fs.existsSync(root)) continue;
      fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .forEach((entry) => {
          const loaded = parseSkill(path.join(root, entry.name), scope);
          if (loaded)
            candidates.push({ id: loaded.id, kind: 'skill', scope, sourcePath: loaded.sourcePath, value: loaded });
        });
    }
    return scopedResourceResolver
      .resolve(candidates)
      .resources.filter((resource) => resource.enabled)
      .map((resource) => ({
        ...resource.value,
        scope: resource.provenance.scope,
        sourcePath: resource.provenance.sourcePath,
        sourceHash: resource.provenance.sourceHash,
        effectiveStatus: resource.effectiveStatus,
      }));
  }

  listMcpServers(projectRoot?: string): AgentRuntimeMcpDescriptor[] {
    this.ensureScaffold();
    const userDescriptors = new Map<string, AgentRuntimeMcpDescriptor>();
    const projectDescriptors = new Map<string, AgentRuntimeMcpDescriptor>();

    const loadDirectory = (root: string, scope: 'user' | 'project', target: Map<string, AgentRuntimeMcpDescriptor>) => {
      if (!fs.existsSync(root)) return;
      fs.readdirSync(root)
        .filter((entry) => entry.endsWith('.mcp.json'))
        .forEach((entry) => {
          const sourcePath = path.join(root, entry);
          const value = readMcpDescriptorFile(sourcePath);
          if (!value) return;
          const transport = MCP_TRANSPORTS.find((candidate) => candidate === value.transport);
          if (!transport) {
            target.set(value.id, {
              ...value,
              transport: value.transport as MCPTransport,
              scope,
              sourcePath,
              enabledByDefault: false,
              blockedReason: 'MCP_TRANSPORT_UNSUPPORTED: ' + String(value.transport),
            });
            return;
          }
          target.set(value.id, {
            ...value,
            transport,
            scope,
            sourcePath,
            enabledByDefault: value.enabledByDefault !== false,
          });
        });
    };

    loadDirectory(appPathService.getUserResourcePaths().mcpPath, 'user', userDescriptors);
    if (projectRoot) {
      loadDirectory(appPathService.getProjectResourcePaths(projectRoot).mcpPath, 'project', projectDescriptors);
    }

    const ids = new Set([...userDescriptors.keys(), ...projectDescriptors.keys()]);
    const resolved: AgentRuntimeMcpDescriptor[] = [];

    const withMcpTrustMetadata = (descriptor: AgentRuntimeMcpDescriptor): AgentRuntimeMcpDescriptor => {
      const descriptorHash = mcpDescriptorHash(descriptor);
      if (descriptor.scope !== 'project' || !projectRoot) {
        return { ...descriptor, descriptorHash, needsRetrust: false };
      }
      const projectRealpath = mcpTrustService.resolveProjectRealpath(projectRoot);
      const trusted = mcpTrustService.isTrusted(projectRealpath, { ...descriptor, descriptorHash });
      return {
        ...descriptor,
        descriptorHash,
        projectRealpath,
        needsRetrust: !trusted,
        ...(trusted ? {} : { blockedReason: mcpUntrustedReason(descriptor.id) }),
      };
    };

    for (const id of Array.from(ids).sort()) {
      const user = userDescriptors.get(id);
      const project = projectDescriptors.get(id);

      if (user && project) {
        if (projectOverridesUserExecutable(user, project)) {
          resolved.push(
            withMcpTrustMetadata({
              ...user,
              scope: 'user',
              sourcePath: user.sourcePath,
              sourceHash: mcpDescriptorHash(user),
              executableOverrideRejected: true,
              blockedReason: `Project MCP "${id}" cannot override user command/args/url/env.`,
              enabledByDefault: project.enabledByDefault === false ? false : user.enabledByDefault,
            }),
          );
          continue;
        }
        resolved.push(
          withMcpTrustMetadata({
            ...user,
            name: project.name || user.name,
            description: project.description,
            enabledByDefault: project.enabledByDefault,
            scope: 'user',
            sourcePath: user.sourcePath,
            sourceHash: mcpDescriptorHash(user),
          }),
        );
        continue;
      }

      if (project) {
        const descriptorHash = mcpDescriptorHash(project);
        resolved.push(
          withMcpTrustMetadata({
            ...project,
            scope: 'project',
            sourceHash: descriptorHash,
            descriptorHash,
          }),
        );
        continue;
      }

      if (user) {
        resolved.push(
          withMcpTrustMetadata({
            ...user,
            scope: 'user',
            sourceHash: mcpDescriptorHash(user),
          }),
        );
      }
    }

    return resolved;
  }
}

export const agentRuntimeConfigService = new AgentRuntimeConfigService();
