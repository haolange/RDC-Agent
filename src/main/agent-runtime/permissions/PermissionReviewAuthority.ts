import { redactSecretsDeep } from '../../runtime/secretRedaction';

/** Delegated execution does not receive human messages or inherit the parent's grants. */
export function permissionReviewAuthority(input: { userMessages: readonly string[]; delegated: boolean }): string {
  return JSON.stringify(
    redactSecretsDeep({
      delegated: input.delegated,
      userMessages: input.delegated ? [] : input.userMessages,
    }).value,
  );
}
