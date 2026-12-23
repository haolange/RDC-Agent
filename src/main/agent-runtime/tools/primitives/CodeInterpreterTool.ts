import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { defaultPythonCommand } from '../../../platform/shell';
import { processSupervisor, type ProcessExitReason } from '../../../runtime/ProcessSupervisor';
import { settingsService } from '../../../settings/settings-core/SettingsService';
import { recordToolImagePreview } from '../../attachments/ToolImagePreviewStore';
import { detectImageMagicMime } from '../../attachments/ConversationAttachmentMaterializer';
import { SHELL_MAX_OUTPUT_BYTES } from '../../../runtime/toolLimits';
import { requireMutationWorkspaceRoot, truncateOutput } from '../../../runtime/toolFiles';
import { processFailureCode, toolFailure } from '../../../runtime/toolFailure';
import type { AgentTool } from '../../agent/AgentTool';

interface InterpreterParams {
  code: string;
  language?: string;
}

interface InterpreterDetails {
  command: string;
  language: string;
  exitCode: number | null;
  exitReason: ProcessExitReason;
  invocation: {
    kind: 'configured-local-interpreter-execution';
    language: 'python';
    code: string;
    codeSha256: string;
    argsPrefix: string[];
  };
  durationMs: number;
  truncated: boolean;
  cwd: string;
  artifactsDir: string;
  imagePreviews?: Array<{
    previewId: string;
    fileName: string;
    mimeType: string;
    width?: number;
    height?: number;
  }>;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function resolveInterpreterCommand(configured: string): string {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;
  return defaultPythonCommand();
}

export const codeInterpreterTool: AgentTool<InterpreterParams, InterpreterDetails> = {
  name: 'code_interpreter',
  label: '代码解释器',
  description:
    'Run a short script with the locally configured interpreter (default: system Python). Artifacts written to RDC_INTERPRETER_ARTIFACTS_DIR are collected. Requires Settings → Tools interpreter configuration to be enabled. Returned executions include exact source and observed exit reason in a hash-bound session artifact, including failures; truncated output remains marked.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'Source to execute.' },
      language: { type: 'string', description: 'Interpreter language hint. Only python is supported.' },
    },
    required: ['code'],
  },
  spec: {
    isReadOnly: false,
    concurrency: 'exclusive',
    isDestructive: false,
    sideEffect: 'process',
    hostCode: 'code',
    category: 'system',
    requiresApproval: true,
    // An executed run is evidence whatever its exit status.
    presentation: { pinEvidence: () => true, keepErrorResults: true },
  },
  permissionHint: 'mutation',

  async execute(toolCallId, params, signal, onUpdate, context) {
    const settings = settingsService.snapshot().user.tooling.codeInterpreter;
    if (!settings.enabled) {
      throw new AppError('CODE_INTERPRETER_DISABLED', 'enable the interpreter in Settings → Tools.');
    }
    const language = (params.language ?? 'python').trim().toLowerCase();
    if (language && language !== 'python' && language !== 'py') {
      throw new AppError('CODE_INTERPRETER_UNSUPPORTED_LANGUAGE', language);
    }
    const cwd = requireMutationWorkspaceRoot(context);
    const command = resolveInterpreterCommand(settings.command);
    const code = params.code;
    const argsPrefix = [...settings.argsPrefix];
    const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdc-interp-'));
    const startedAt = Date.now();
    const args = [...argsPrefix, '-c', code];
    const env = {
      ...process.env,
      ...settings.env,
      RDC_INTERPRETER_ARTIFACTS_DIR: artifactsDir,
      PYTHONIOENCODING: 'utf-8',
    };

    let stdout = '';
    const supervised = processSupervisor.spawn('shell', command, args, {
      cwd,
      env,
      windowsHide: true,
      timeoutMs: settings.timeoutMs,
      abortSignal: signal,
      ringBufferBytes: SHELL_MAX_OUTPUT_BYTES * 2,
    });
    supervised.child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      onUpdate?.({ content: [{ type: 'text', text: truncateOutput(stdout, SHELL_MAX_OUTPUT_BYTES) }] });
    });
    supervised.child.stderr?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      onUpdate?.({ content: [{ type: 'text', text: truncateOutput(stdout, SHELL_MAX_OUTPUT_BYTES) }] });
    });
    const info = await supervised.join(settings.timeoutMs);
    stdout = supervised.stdout.toString() || stdout;
    const stderr = supervised.stderr.toString();
    const combined = [stdout, stderr].filter(Boolean).join('\n');
    const imagePreviews =
      settings.artifactsEnabled && context?.sessionId
        ? await collectArtifactPreviews(artifactsDir, context.sessionId, toolCallId)
        : [];
    const failed = info.reason !== 'exit' || info.code !== 0;
    const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
      {
        type: 'text',
        text: truncateOutput(combined || (failed ? '[interpreter failed]' : '[ok]'), SHELL_MAX_OUTPUT_BYTES),
      },
    ];
    if (context?.visionInputMode === 'native') {
      for (const preview of imagePreviews) {
        const bytes = await fs.readFile(path.join(artifactsDir, preview.fileName)).catch(() => null);
        if (!bytes) continue;
        content.push({ type: 'image', data: bytes.toString('base64'), mimeType: preview.mimeType });
      }
    }
    const details: InterpreterDetails = {
      command,
      language: 'python',
      exitCode: info.code,
      exitReason: info.reason,
      invocation: {
        kind: 'configured-local-interpreter-execution',
        language: 'python',
        code,
        codeSha256: createHash('sha256').update(code, 'utf8').digest('hex'),
        argsPrefix,
      },
      durationMs: Date.now() - startedAt,
      truncated: Buffer.byteLength(combined, 'utf8') > SHELL_MAX_OUTPUT_BYTES,
      cwd,
      artifactsDir,
      imagePreviews,
    };
    return failed
      ? toolFailure(processFailureCode(info.reason, 'CODE_INTERPRETER_FAILED'), content, details)
      : { content, details };
  },
};

async function collectArtifactPreviews(
  artifactsDir: string,
  sessionId: string,
  toolCallId: string,
): Promise<NonNullable<InterpreterDetails['imagePreviews']>> {
  const entries = await fs.readdir(artifactsDir, { withFileTypes: true }).catch(() => []);
  const previews: NonNullable<InterpreterDetails['imagePreviews']> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    const filePath = path.join(artifactsDir, entry.name);
    const header = await fs
      .readFile(filePath)
      .then((bytes) => bytes.subarray(0, 16))
      .catch(() => null);
    if (!header) continue;
    const mimeType = detectImageMagicMime(header);
    if (!mimeType || mimeType === 'image/svg+xml') continue;
    const recorded = await recordToolImagePreview({
      sessionId,
      toolCallId,
      fileName: entry.name,
      sourcePath: filePath,
      mimeType,
    });
    previews.push(recorded);
  }
  return previews;
}
