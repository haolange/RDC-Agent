/**
 * Re-export shared conversation branch resolver for main-process call sites.
 * Source of truth: `@shared/conversation/conversationBranchResolver`.
 */
export {
  createDefaultBranchState,
  findForkForVisibleUserMessage,
  getConcreteForkBranches,
  normalizeBranchId,
  repairConversationBranchState,
  resolveVisibleConversationMessages,
  shouldShowForkNavigatorForMessage,
} from '@shared/conversation/conversationBranchResolver';
