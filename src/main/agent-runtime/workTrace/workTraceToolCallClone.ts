import type { ConversationToolCall } from '@shared/types/conversation';

export function cloneToolCall(toolCall: ConversationToolCall): ConversationToolCall {
  return {
    ...toolCall,
    hookDiagnostics: toolCall.hookDiagnostics?.map((diagnostic) => ({ ...diagnostic })),
    providerOutputRef: toolCall.providerOutputRef ? { ...toolCall.providerOutputRef } : undefined,
    userInputQuestions: toolCall.userInputQuestions?.map((question) => ({
      ...question,
      options: question.options.map((option) => ({ ...option })),
    })),
    planReview: toolCall.planReview
      ? {
          ...toolCall.planReview,
          summary: [...toolCall.planReview.summary],
          sections: toolCall.planReview.sections.map((section) => ({ ...section })),
          handoffOptions: toolCall.planReview.handoffOptions.map((option) => ({
            ...option,
            ...(option.labelTranslations ? { labelTranslations: { ...option.labelTranslations } } : {}),
          })),
          decision: toolCall.planReview.decision ? { ...toolCall.planReview.decision } : undefined,
        }
      : undefined,
    resourceRefs: toolCall.resourceRefs?.map((resource) => ({ ...resource })),
    imagePreviews: toolCall.imagePreviews?.map((preview) => ({ ...preview })),
    runtimeRecovery: toolCall.runtimeRecovery ? { ...toolCall.runtimeRecovery } : undefined,
    approval: toolCall.approval
      ? {
          ...toolCall.approval,
          ...(toolCall.approval.failedChecks ? { failedChecks: [...toolCall.approval.failedChecks] } : {}),
          ...(toolCall.approval.escalatedFrom
            ? {
                escalatedFrom: {
                  ...toolCall.approval.escalatedFrom,
                  failedChecks: [...toolCall.approval.escalatedFrom.failedChecks],
                },
              }
            : {}),
        }
      : undefined,
  };
}
