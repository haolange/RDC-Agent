import { ProviderStreamProtocolError, type AssistantStreamBuilder } from './AssistantStreamBuilder';
import { StreamChannelRefs } from './streamChannelRefs';
import type {
  ProviderOutputRef,
  ProviderContinuationArtifact,
  TextContent,
  ThinkingArtifactSource,
} from '../../core/types';
import type { ThinkingContentInput } from '../../reasoning/ReasoningArtifacts';
import type { ReasoningEventSummary } from '@shared/types/reasoning';

export type ResponsesThinkingMode = 'summary' | 'raw' | 'opaque';

export interface ResponsesItemIdentity {
  outputIndex: number;
  itemId?: string;
  kind: string;
  complete: boolean;
}

interface TextPart {
  text: string;
  complete: boolean;
}

interface ReasoningItemState {
  identity: ResponsesItemIdentity;
  mode: ResponsesThinkingMode;
  artifact?: ProviderContinuationArtifact;
  summary: Map<number, TextPart>;
  raw: Map<number, TextPart>;
}

interface TextItemState {
  identity: ResponsesItemIdentity;
  parts: Map<number, TextPart>;
  started: boolean;
  initialPhase?: TextContent['phase'];
  confirmedPhase?: TextContent['phase'];
}

type SummaryPartReport = ReasoningEventSummary['summaryParts'][number];
type Sources = Record<ResponsesThinkingMode, ThinkingArtifactSource>;

function acceptPart(
  parts: Map<number, TextPart>,
  index: number,
  text: string,
  complete: boolean,
  ref: ProviderOutputRef,
): string {
  const part = parts.get(index) ?? { text: '', complete: false };
  if (complete && text === part.text) {
    part.complete = true;
    parts.set(index, part);
    return '';
  }
  if (
    part.complete ||
    (complete && !text.startsWith(part.text)) ||
    ((parts.size > 1 || !part.text) && [...parts.keys()].some((previous) => previous > index))
  ) {
    throw new ProviderStreamProtocolError(
      'PROVIDER_STREAM_MALFORMED_FRAME',
      ref,
      'Responses content conflicts with a previously emitted part.',
    );
  }
  const delta = complete ? text.slice(part.text.length) : text;
  parts.set(index, { text: part.text + delta, complete });
  return delta;
}

export class ResponsesItemChannels {
  private readonly channels: StreamChannelRefs;
  private readonly itemIndexById = new Map<string, number>();
  private readonly identities = new Map<number, ResponsesItemIdentity>();
  private readonly reasoning = new Map<number, ReasoningItemState>();
  private readonly summaryReports = new Map<string, SummaryPartReport>();
  private readonly texts = new Map<number, TextItemState>();
  private readonly toolRefs = new Map<number, ProviderOutputRef>();
  constructor(
    private readonly protocol: string,
    private readonly builder: AssistantStreamBuilder,
    private readonly sources: Sources,
  ) {
    this.channels = new StreamChannelRefs(protocol);
  }

  identify(
    index: number | undefined,
    id: string,
    kind: string,
    stage: 'open' | 'partDone' | 'itemDone',
  ): ResponsesItemIdentity {
    const known = id ? this.itemIndexById.get(id) : undefined;
    const outputIndex = index ?? known ?? 0;
    const prior = this.identities.get(outputIndex);
    const collision = (message: string) =>
      new ProviderStreamProtocolError(
        'PROVIDER_STREAM_CHANNEL_COLLISION',
        { protocol: this.protocol, providerBlockKey: 'output', contentIndex: outputIndex },
        message,
      );
    if (prior && prior.kind !== kind)
      throw collision('Responses item changed type at output index ' + outputIndex + '.');
    if (known !== undefined && known !== outputIndex)
      throw collision('Responses item moved from output index ' + known + ' to ' + outputIndex + '.');
    if (id && prior?.itemId && prior.itemId !== id)
      throw collision('Responses item ID changed at output index ' + outputIndex + '.');
    if (id) this.itemIndexById.set(id, outputIndex);
    if (prior) {
      if (prior.complete && stage === 'open')
        throw new ProviderStreamProtocolError(
          'PROVIDER_STREAM_BLOCK_CLOSED',
          { protocol: this.protocol, providerBlockKey: 'output', contentIndex: outputIndex },
          'Responses item received new content after completion.',
        );
      if (id) prior.itemId = id;
      if (stage === 'itemDone') prior.complete = true;
      return prior;
    }
    const identity = { outputIndex, itemId: id || undefined, kind, complete: stage === 'itemDone' };
    this.identities.set(outputIndex, identity);
    return identity;
  }

  toolRef(identity: ResponsesItemIdentity): ProviderOutputRef {
    const index = identity.outputIndex;
    const existing = this.toolRefs.get(index);
    if (existing) return existing;
    const ref = this.channels.ref({
      providerBlockKey: 'output:tool:' + index,
      sourceIndex: index,
      itemId: identity.itemId,
    });
    this.toolRefs.set(index, ref);
    return ref;
  }

  reasoningItem(
    identity: ResponsesItemIdentity,
    mode: ResponsesThinkingMode,
    artifact?: ProviderContinuationArtifact,
  ): ReasoningItemState {
    const index = identity.outputIndex;
    const state = this.reasoning.get(index);
    if (state) {
      if (artifact) {
        state.artifact = artifact;
        this.builder.updateThinking(this.reasoningRef(state), this.meta(state.mode, artifact));
      }
      return state;
    }
    const created = {
      identity,
      mode,
      raw: new Map<number, TextPart>(),
      summary: new Map<number, TextPart>(),
      artifact,
    };
    this.reasoning.set(index, created);
    this.builder.startThinking(this.reasoningRef(created), this.meta(mode, artifact));
    return created;
  }

  reasoningPart(
    identity: ResponsesItemIdentity,
    mode: 'raw' | 'summary',
    index: number,
    text: string,
    complete: boolean,
  ): void {
    const state = this.reasoningItem(identity, mode);
    const parts = state[mode];
    const ref = this.reasoningRef(state);
    const paragraph = mode === 'summary' && parts.size > 0 && !parts.has(index);
    const delta = acceptPart(parts, index, text, complete, ref);
    if (mode === 'summary') {
      const itemKey = 'reasoning:' + (identity.itemId ?? identity.outputIndex);
      const key = itemKey + '#' + index;
      const report: SummaryPartReport = this.summaryReports.get(key) ?? {
        itemKey,
        index,
        streamedChars: 0,
        recovered: false,
      };
      if (complete) {
        report.completedChars = text.length;
        if (delta) report.recovered = true;
      } else report.streamedChars += delta.length;
      this.summaryReports.set(key, report);
    }
    if (!delta) return;
    state.mode = mode;
    this.builder.appendThinking(ref, (paragraph ? '\n\n' : '') + delta, this.meta(mode, state.artifact));
  }

  summaryPartReports(): SummaryPartReport[] {
    return [...this.summaryReports.values()].sort(
      (left, right) => left.itemKey.localeCompare(right.itemKey) || left.index - right.index,
    );
  }

  private textState(identity: ResponsesItemIdentity): TextItemState {
    const existing = this.texts.get(identity.outputIndex);
    if (existing) return existing;
    const created: TextItemState = { identity, parts: new Map(), started: false };
    this.texts.set(identity.outputIndex, created);
    return created;
  }

  textPart(identity: ResponsesItemIdentity, index: number, text: string, complete: boolean): void {
    const state = this.textState(identity);
    const ref = this.textRef(state);
    const delta = acceptPart(state.parts, index, text, complete, ref);
    if (!delta) return;
    if (!state.started) {
      this.builder.startText(ref);
      state.started = true;
    }
    this.builder.appendText(ref, delta);
  }

  setPhase(identity: ResponsesItemIdentity, value: unknown, complete: boolean): void {
    if (value !== 'commentary' && value !== 'final_answer') return;
    const state = this.textState(identity);
    if (!complete) state.initialPhase = value;
    else if (state.confirmedPhase && state.confirmedPhase !== value) {
      throw new ProviderStreamProtocolError(
        'PROVIDER_STREAM_MALFORMED_FRAME',
        this.textRef(state),
        'Responses output item has conflicting completion phases.',
      );
    } else state.confirmedPhase = value;
  }

  // Only the response snapshot can settle missing parts or phases without reopening a closed block.
  closeRemaining(): void {
    for (const state of this.reasoning.values())
      this.builder.endThinking(this.reasoningRef(state), this.meta(state.mode, state.artifact));
    for (const state of this.texts.values())
      if (state.started) this.builder.endText(this.textRef(state), state.confirmedPhase ?? state.initialPhase);
  }

  private reasoningRef(state: ReasoningItemState) {
    return this.channels.ref({
      providerBlockKey: `output:reasoning:${state.identity.outputIndex}`,
      sourceIndex: state.identity.outputIndex,
      itemId: state.identity.itemId,
    });
  }

  private textRef(state: TextItemState) {
    return this.channels.ref({
      providerBlockKey: `output:text:${state.identity.outputIndex}`,
      sourceIndex: state.identity.outputIndex,
      itemId: state.identity.itemId,
    });
  }

  private meta(mode: ResponsesThinkingMode, artifact?: ProviderContinuationArtifact): ThinkingContentInput {
    return {
      kind: mode,
      source: mode === 'raw' ? this.sources.raw : mode === 'summary' ? this.sources.summary : this.sources.opaque,
      visibility: mode === 'raw' ? 'raw-collapsed' : mode === 'summary' ? 'summary' : 'hidden',
      continuation: artifact,
    };
  }
}
