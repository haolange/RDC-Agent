import { CONTEXT_CATEGORY_IDS, type ContextCategoryId, type ContextUsageBreakdownId } from '@shared/types/session';
import type { IconName } from '../../ui/Icon';
import type { TranslationKey } from '../../i18n';

/** The categories that occupy the window, in the order a bar, a ring and a legend draw them. */
export const OCCUPYING_CATEGORIES: readonly ContextCategoryId[] = CONTEXT_CATEGORY_IDS.filter(
  (id) => id !== 'deferred_tools',
);

/** Listed by name only and loaded when the model asks: shown, but no part of what a request held. */
export const isOffWindow = (id: ContextUsageBreakdownId): boolean => id === 'deferred_tools' || id === 'free';

export const CATEGORY_LABEL_KEYS: Record<ContextUsageBreakdownId, TranslationKey> = {
  system_prompt: 'contextBreakdown.category.system_prompt',
  instructions: 'contextBreakdown.category.instructions',
  skills: 'contextBreakdown.category.skills',
  runtime_context: 'contextBreakdown.category.runtime_context',
  tools: 'contextBreakdown.category.tools',
  mcp_tools: 'contextBreakdown.category.mcp_tools',
  subagents: 'contextBreakdown.category.subagents',
  conversation: 'contextBreakdown.category.conversation',
  deferred_tools: 'contextBreakdown.category.deferred_tools',
  free: 'contextBreakdown.category.free',
};

/** What a category's count stands for; categories without one show no count. */
export const CATEGORY_COUNT_KEYS: Partial<Record<ContextUsageBreakdownId, TranslationKey>> = {
  instructions: 'contextBreakdown.count.files',
  skills: 'contextBreakdown.count.items',
  tools: 'contextBreakdown.count.items',
  mcp_tools: 'contextBreakdown.count.items',
  conversation: 'contextBreakdown.count.turns',
  deferred_tools: 'contextBreakdown.count.items',
};

/** One sentence under an opened category: what it is and what the person can do about it. */
export const CATEGORY_ABOUT_KEYS: Record<ContextCategoryId, TranslationKey> = {
  system_prompt: 'contextComposition.about.system_prompt',
  instructions: 'contextComposition.about.instructions',
  skills: 'contextComposition.about.skills',
  runtime_context: 'contextComposition.about.runtime_context',
  tools: 'contextComposition.about.tools',
  mcp_tools: 'contextComposition.about.mcp_tools',
  subagents: 'contextComposition.about.subagents',
  conversation: 'contextComposition.about.conversation',
  deferred_tools: 'contextComposition.about.deferred_tools',
};

export const CATEGORY_ICONS: Record<ContextCategoryId, IconName> = {
  system_prompt: 'file-text',
  instructions: 'book',
  skills: 'nav-skills',
  runtime_context: 'monitor',
  tools: 'tool',
  mcp_tools: 'plug',
  subagents: 'nav-agents',
  conversation: 'background-message',
  deferred_tools: 'tool-search',
};
