import { toolCategoryLabel } from './toolCategoryLabel';
import type { Translator } from '../i18n/messages';

export const formatToolApprovalReason = (value: string | undefined, t: Translator, automatic = false): string => {
  const text = value?.trim() ?? '';
  if (!text) return '';
  if (text.startsWith('Policy requires approval for ') && text.endsWith('. Read the frozen RDC catalog.'))
    return t('composer.toolApprovalRdcCatalogPolicy');
  const match =
    text.match(/^Network tool "([^"]+)" requires approval in the current permission mode\.?$/i) ??
    text.match(/^Tool "([^"]+)" requires approval(?: before it can run)?\.?$/i);
  if (!match) return text;
  const tool = toolCategoryLabel(match[1], t);
  return automatic ? tool : t('chat.approvalRequiredTool', { tool });
};
