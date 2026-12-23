import { toContinuationMetadata } from './ContinuationArtifacts';
import type { ThinkingArtifact as SharedThinkingArtifact } from '@shared/types/reasoning';
import type {
  ProviderContinuationArtifact,
  ThinkingArtifactKind,
  ThinkingArtifactSource,
  ThinkingArtifactVisibility,
  ThinkingContent,
} from '../core/types';

export interface ThinkingContentInput {
  text?: string;
  kind?: ThinkingArtifactKind;
  source?: ThinkingArtifactSource;
  visibility?: ThinkingArtifactVisibility;
  continuation?: ProviderContinuationArtifact;
}

const DEFAULT_KIND: ThinkingArtifactKind = 'raw';
const DEFAULT_SOURCE: ThinkingArtifactSource = 'unknown';
const DEFAULT_VISIBILITY: ThinkingArtifactVisibility = 'raw-collapsed';

export function createThinkingContent(input: ThinkingContentInput = {}): ThinkingContent {
  const text = input.text?.trim();
  const kind = input.kind ?? (input.continuation && !text ? 'opaque' : DEFAULT_KIND);
  return {
    type: 'thinking',
    ...(text ? { text } : {}),
    kind,
    source: input.source ?? DEFAULT_SOURCE,
    visibility: input.visibility ?? defaultVisibility(kind),
    ...(input.continuation ? { continuation: input.continuation } : {}),
  };
}
export function appendThinkingText(thinking: ThinkingContent, delta: string): ThinkingContent {
  if (!delta) return thinking;
  const text = (thinking.text ?? '') + delta;
  return {
    ...thinking,
    ...(text ? { text } : { text: undefined }),
  };
}

export function mergeThinkingContent(thinking: ThinkingContent, patch: ThinkingContentInput): ThinkingContent {
  return {
    ...thinking,
    ...(patch.text !== undefined ? { text: patch.text.trim() || undefined } : {}),
    ...(patch.kind ? { kind: patch.kind } : {}),
    ...(patch.source ? { source: patch.source } : {}),
    ...(patch.visibility ? { visibility: patch.visibility } : {}),
    ...(patch.continuation ? { continuation: patch.continuation } : {}),
  };
}

export function getThinkingText(thinking: Pick<ThinkingContent, 'text'> | null | undefined): string {
  return thinking?.text?.trim() ?? '';
}
export function toSharedThinkingArtifact(thinking: ThinkingContent): SharedThinkingArtifact {
  return {
    text: thinking.text,
    kind: thinking.kind,
    source: thinking.source,
    visibility: thinking.visibility,
    continuation: toContinuationMetadata(thinking.continuation),
    providerOutputRef: thinking.providerOutputRef ? { ...thinking.providerOutputRef } : undefined,
  };
}

function defaultVisibility(kind: ThinkingArtifactKind): ThinkingArtifactVisibility {
  if (kind === 'summary') return 'summary';
  if (kind === 'opaque') return 'hidden';
  return DEFAULT_VISIBILITY;
}
