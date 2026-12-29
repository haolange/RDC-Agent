import { RDC_ACTIONS } from '@shared/constants/rdcActions';
import type { Translator, TranslationKey } from '../i18n/messages';

/** Built-in categories, specific RenderDoc operations, and the owning server for MCP tools. */
export function toolCategoryLabel(toolName: string, t: Translator): string {
  const key = `chat.toolDisplay.${toolName}.category` as TranslationKey;
  const label = t(key);
  if (label !== key) return label;
  const rdc = /^rd\.([a-z_]+)\.([a-z0-9_]+)$/.exec(toolName);
  if (rdc) {
    const [, area = '', action = ''] = rdc;
    return t('composer.toolApprovalRdcOperation', {
      area: area.replaceAll('_', ' '),
      action: action.replaceAll('_', ' '),
    });
  }
  const mcp = /^mcp__(.+)__([^_].*)$/.exec(toolName);
  return mcp ? t('composer.toolApprovalMcpTool', { server: mcp[1] }) : t('composer.toolApprovalGenericTool');
}

/** Labels shared between the work row and the single-use approval card. */
export function rdcRequestLabel(operation: string, t: Translator): string {
  const action = RDC_ACTIONS.find((candidate) => candidate === operation);
  return action ? t(`chat.toolDisplay.rdc.action.${action}`) : toolCategoryLabel(operation, t);
}
