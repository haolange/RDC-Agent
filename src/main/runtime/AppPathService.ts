import fs from 'fs';
import os from 'os';
import path from 'path';
import { app } from 'electron';
import { defaultAppDataDir } from '../platform/paths';
import { resolveCanonicalUserDataPath } from './userDataPath';

export interface UserResourcePaths {
  userResourceRoot: string;
  configPath: string;
  instructionsPath: string;
  agentsPath: string;
  skillsPath: string;
  mcpPath: string;
  hooksPath: string;
  policiesPath: string;
  knowledgePath: string;
  memoryPath: string;
  gpuIntermediateRoot: string;
}

export interface ProjectResourcePaths {
  projectRoot: string;
  projectResourceRoot: string;
  gitignorePath: string;
  agentsPath: string;
  skillsPath: string;
  mcpPath: string;
  hooksPath: string;
  policiesPath: string;
  knowledgePath: string;
  memoryPath: string;
  plansPath: string;
  inputsPath: string;
  artifactsPath: string;
  replayPath: string;
}

export interface AppStatePaths {
  appStateRoot: string;
  projectsPath: string;
  sessionsPath: string;
  tasksPath: string;
  llmCallsPath: string;
  secretsPath: string;
  logsPath: string;
  logPath: string;
  capturePreviewsPath: string;
  /** One derived source index per opened project root; rebuilt from the project when unreadable. */
  projectIndexPath: string;
  profileStatePath: string;
  attachmentStagingPath: string;
}

/**
 * Canonical aggregate used by main-process services that need both User Scope
 * resources and application-internal state paths.
 */
export interface RuntimePaths extends UserResourcePaths, AppStatePaths {
  settingsPath: string;
}

const CONFIG_FILE_NAME = 'config.json';
const LOG_FILE_NAME = 'gpu-agent.log';
const PROJECT_GITIGNORE = ['inputs/', 'artifacts/', 'memory/', 'runtime/', 'replay/', 'replay.lock', ''].join('\n');
const sanitizePathSegment = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '-');
const normalizePath = (targetPath: string): string => path.resolve(targetPath);

export class AppPathService {
  private runtimeInitMemo: { key: string; paths: RuntimePaths } | null = null;

  private getUserDataRoot(): string {
    const appDataRoot = app?.getPath?.('appData') || defaultAppDataDir();
    return resolveCanonicalUserDataPath(process.env.GPU_AGENT_USER_DATA, appDataRoot);
  }

  private isolatedUserResourceRoot: string | null = null;

  /**
   * The disposable Browser QA instance keeps its user resources inside its own temporary userData, so it never reads
   * or writes the machine's ~/.gpu-agent. Set once at startup, before anything reads a path.
   */
  isolateUserResourceRoot(root: string): void {
    this.isolatedUserResourceRoot = normalizePath(root);
  }

  getUserResourceRoot(): string {
    return this.isolatedUserResourceRoot ?? normalizePath(path.join(os.homedir(), '.gpu-agent'));
  }

  /**
   * Builtin agent-runtime root: packaged app path, repo `resources/agent-runtime`,
   * then Electron `process.resourcesPath`. First existing candidate wins.
   */
  getBuiltinAgentRuntimeRoot(): string {
    const appResources = path.join(app?.getAppPath?.() || process.cwd(), 'resources', 'agent-runtime');
    const candidates = [
      appResources,
      path.join(process.cwd(), 'resources', 'agent-runtime'),
      path.join(process.resourcesPath ?? '', 'agent-runtime'),
    ];
    return (
      candidates.map((candidate) => path.resolve(candidate)).find((candidate) => fs.existsSync(candidate)) ??
      path.resolve(appResources)
    );
  }

  getBuiltinAgentsPath(): string {
    return path.join(this.getBuiltinAgentRuntimeRoot(), 'agents');
  }

  getBuiltinSkillsPath(): string {
    return path.join(this.getBuiltinAgentRuntimeRoot(), 'skills');
  }

  getBuiltinHooksPath(): string {
    return path.join(this.getBuiltinAgentRuntimeRoot(), 'hooks');
  }

  getUserResourcePaths(): UserResourcePaths {
    const userResourceRoot = this.getUserResourceRoot();
    return {
      userResourceRoot,
      configPath: path.join(userResourceRoot, CONFIG_FILE_NAME),
      instructionsPath: path.join(userResourceRoot, 'GPU.md'),
      agentsPath: path.join(userResourceRoot, 'agents'),
      skillsPath: path.join(userResourceRoot, 'skills'),
      mcpPath: path.join(userResourceRoot, 'mcp'),
      hooksPath: path.join(userResourceRoot, 'hooks'),
      policiesPath: path.join(userResourceRoot, 'policies'),
      knowledgePath: path.join(userResourceRoot, 'knowledge'),
      memoryPath: path.join(userResourceRoot, 'memory'),
      gpuIntermediateRoot: path.join(userResourceRoot, 'gpu-tool-intermediate'),
    };
  }

  getAppStatePaths(): AppStatePaths {
    const userDataRoot = this.getUserDataRoot();
    const appStateRoot = path.join(userDataRoot, 'state');
    const logsPath = path.join(userDataRoot, 'logs');
    return {
      appStateRoot,
      projectsPath: path.join(appStateRoot, 'projects'),
      sessionsPath: path.join(appStateRoot, 'sessions'),
      tasksPath: path.join(appStateRoot, 'tasks'),
      llmCallsPath: path.join(appStateRoot, 'llm-calls'),
      secretsPath: path.join(userDataRoot, 'secrets'),
      logsPath,
      logPath: path.join(logsPath, LOG_FILE_NAME),
      capturePreviewsPath: path.join(userDataRoot, 'capture-previews'),
      projectIndexPath: path.join(appStateRoot, 'project-index'),
      profileStatePath: path.join(appStateRoot, 'profile'),
      attachmentStagingPath: path.join(appStateRoot, 'staging', 'attachments'),
    };
  }

  getProjectResourcePaths(projectRoot: string): ProjectResourcePaths {
    const resolvedProjectRoot = normalizePath(projectRoot);
    const projectResourceRoot = path.join(resolvedProjectRoot, '.gpu-agent');
    return {
      projectRoot: resolvedProjectRoot,
      projectResourceRoot,
      gitignorePath: path.join(projectResourceRoot, '.gitignore'),
      agentsPath: path.join(projectResourceRoot, 'agents'),
      skillsPath: path.join(projectResourceRoot, 'skills'),
      mcpPath: path.join(projectResourceRoot, 'mcp'),
      hooksPath: path.join(projectResourceRoot, 'hooks'),
      policiesPath: path.join(projectResourceRoot, 'policies'),
      knowledgePath: path.join(projectResourceRoot, 'knowledge'),
      memoryPath: path.join(projectResourceRoot, 'memory'),
      plansPath: path.join(projectResourceRoot, 'plans'),
      inputsPath: path.join(projectResourceRoot, 'inputs'),
      artifactsPath: path.join(projectResourceRoot, 'artifacts'),
      replayPath: path.join(projectResourceRoot, 'replay'),
    };
  }

  initializeRuntime(): RuntimePaths {
    const paths = this.getRuntimePaths();
    const memoKey = `${paths.userResourceRoot}\u0000${paths.appStateRoot}`;
    if (this.runtimeInitMemo?.key === memoKey) {
      return this.runtimeInitMemo.paths;
    }
    const directories = [
      paths.userResourceRoot,
      paths.agentsPath,
      paths.skillsPath,
      paths.mcpPath,
      paths.hooksPath,
      paths.policiesPath,
      paths.knowledgePath,
      paths.memoryPath,
      paths.appStateRoot,
      paths.projectsPath,
      paths.sessionsPath,
      paths.tasksPath,
      paths.llmCallsPath,
      paths.secretsPath,
      paths.logsPath,
      paths.capturePreviewsPath,
      paths.profileStatePath,
      paths.attachmentStagingPath,
    ];
    directories.forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
    this.runtimeInitMemo = { key: memoKey, paths };
    return paths;
  }

  initializeProjectResources(projectRoot: string): ProjectResourcePaths {
    const paths = this.getProjectResourcePaths(projectRoot);
    [
      paths.projectResourceRoot,
      paths.agentsPath,
      paths.skillsPath,
      paths.mcpPath,
      paths.hooksPath,
      paths.policiesPath,
      paths.knowledgePath,
      paths.memoryPath,
      paths.plansPath,
      paths.inputsPath,
      paths.artifactsPath,
    ].forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
    if (!fs.existsSync(paths.gitignorePath)) {
      fs.writeFileSync(paths.gitignorePath, PROJECT_GITIGNORE, 'utf8');
    } else {
      const current = fs.readFileSync(paths.gitignorePath, 'utf8');
      if (!current.split(/\r?\n/u).some((line) => line.trim() === 'replay/')) {
        fs.appendFileSync(paths.gitignorePath, `${current.endsWith('\n') ? '' : '\n'}replay/\n`, 'utf8');
      }
      if (!current.split(/\r?\n/u).some((line) => line.trim() === 'replay.lock')) {
        fs.appendFileSync(paths.gitignorePath, `${current.endsWith('\n') ? '' : '\n'}replay.lock\n`, 'utf8');
      }
    }
    return paths;
  }

  getRuntimePaths(): RuntimePaths {
    const user = this.getUserResourcePaths();
    const state = this.getAppStatePaths();
    return {
      ...user,
      ...state,
      settingsPath: user.configPath,
    };
  }

  getCapturePreviewDir(projectId: string): string {
    return path.join(this.getAppStatePaths().capturePreviewsPath, sanitizePathSegment(projectId || 'default'));
  }

  getCapturePreviewPath(projectId: string, inputId: string): string {
    return path.join(this.getCapturePreviewDir(projectId), `${sanitizePathSegment(inputId || 'capture')}-latest.png`);
  }

  getLiveReplayPreviewPath(sessionId: string): string {
    return path.join(
      this.getAppStatePaths().capturePreviewsPath,
      'live',
      `${sanitizePathSegment(sessionId || 'session')}.png`,
    );
  }
}

export const appPathService = new AppPathService();
