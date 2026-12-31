import { gpuRequestLabel, toolCategoryLabel } from './toolCategoryLabel';
import type { Translator } from '../i18n/messages';

/** The labelled lines main puts under a GPU approval request. */
const GPU_DETAIL_LINES = [
  ['Event: ', 'composer.toolApprovalGpuEvent'],
  ['Program: ', 'composer.toolApprovalGpuProgram'],
  ['Arguments: ', 'composer.toolApprovalGpuArguments'],
  ['Working directory: ', 'composer.toolApprovalGpuDirectory'],
  ['Environment: ', 'composer.toolApprovalGpuEnvironment'],
  ['Access protected path: ', 'composer.toolApprovalGpuProtected'],
  ['Replace existing file: ', 'composer.toolApprovalGpuOverwrite'],
] as const;

function gpuDetailLine(line: string, t: Translator): string {
  if (line === 'Working directory: default') return t('composer.toolApprovalGpuDefaultDirectory');
  const match = GPU_DETAIL_LINES.find(([prefix]) => line.startsWith(prefix));
  return match ? t(match[1], { value: line.slice(match[0].length) }) : line;
}

export const formatToolApprovalReason = (value: string | undefined, t: Translator, automatic = false): string => {
  const text = value?.trim() ?? '';
  if (!text) return '';
  const [summary, ...details] = text.split('\n');
  const gpu =
    /^(Policy requires approval for gpu\. )?GPU tool access: (?:observe|mutate|execute)\. ([a-z0-9_.]+)\.$/u.exec(
      summary!,
    );
  if (gpu) {
    const action = gpuRequestLabel(gpu[2]!, t);
    if (automatic) return action;
    return [
      t(gpu[1] ? 'composer.toolApprovalGpuPolicy' : 'composer.toolApprovalGpuRequest', { action }),
      ...details.map((line) => gpuDetailLine(line, t)),
    ].join(' ');
  }
  const match =
    text.match(/^Network tool "([^"]+)" requires approval in the current permission mode\.?$/i) ??
    text.match(/^Tool "([^"]+)" requires approval(?: before it can run)?\.?$/i);
  if (!match) return text;
  const tool = toolCategoryLabel(match[1], t);
  return automatic ? tool : t('chat.approvalRequiredTool', { tool });
};
