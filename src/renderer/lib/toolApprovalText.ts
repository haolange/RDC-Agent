import { gpuRequestLabel, toolCategoryLabel } from './toolCategoryLabel';
import type { Translator } from '../i18n/messages';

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
      ...details.map((line) => {
        if (line.startsWith('Event: '))
          return t('composer.toolApprovalGpuEvent', { event: line.slice('Event: '.length) });
        if (line.startsWith('Access protected path: '))
          return t('composer.toolApprovalGpuProtected', { path: line.slice('Access protected path: '.length) });
        if (line.startsWith('Replace existing file: '))
          return t('composer.toolApprovalGpuOverwrite', { path: line.slice('Replace existing file: '.length) });
        return line;
      }),
    ].join(' ');
  }
  const match =
    text.match(/^Network tool "([^"]+)" requires approval in the current permission mode\.?$/i) ??
    text.match(/^Tool "([^"]+)" requires approval(?: before it can run)?\.?$/i);
  if (!match) return text;
  const tool = toolCategoryLabel(match[1], t);
  return automatic ? tool : t('chat.approvalRequiredTool', { tool });
};
