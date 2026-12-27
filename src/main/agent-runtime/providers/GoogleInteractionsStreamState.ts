import { createProviderStateRef } from '../reasoning/ProviderStateRefs';
import { AssistantStreamBuilder, ProviderStreamProtocolError } from './internal/AssistantStreamBuilder';
import { StreamChannelRefs } from './internal/streamChannelRefs';
import { createProviderStreamFailure } from './internal/http';
import { normalizeUsage, type UsageFieldMap } from './internal/usageNormalizer';
import { GoogleInteractionsStepState } from './GoogleInteractionsStepState';
import type { StopReason } from '../core/types';
import type { RequestPlan } from '@shared/types/providerCapability';

const PROVIDER_API = 'google-interactions';

const INTERACTIONS_USAGE_FIELDS: UsageFieldMap<Record<string, unknown>> = {
  inputTokens: (usage) => numberValue(usage.total_input_tokens),
  outputTokens: (usage) => numberValue(usage.total_output_tokens),
  // The interaction's own total; one that reports none counts zero rather than a sum.
  totalTokens: (usage) => numberValue(usage.total_tokens) ?? 0,
  cacheReadTokens: (usage) => numberValue(usage.total_cached_tokens),
  reasoningTokens: (usage) => numberValue(usage.total_thought_tokens),
};

export interface GoogleInteractionsOutcome {
  terminalSeen: boolean;
  sawOutput: boolean;
  finishReason: StopReason;
}

export class GoogleInteractionsStreamState {
  private readonly channels = new StreamChannelRefs(PROVIDER_API);
  private readonly terminalRef = this.channels.ref({
    providerBlockKey: 'interaction:terminal',
    contentIndex: 1_000_000,
  });
  private readonly steps: GoogleInteractionsStepState;
  private interactionId: string | undefined;
  private terminalSeen = false;
  private finishReason: StopReason = 'stop';

  constructor(
    private readonly builder: AssistantStreamBuilder,
    private readonly requestPlan: RequestPlan,
  ) {
    this.steps = new GoogleInteractionsStepState(builder, requestPlan, () => this.interactionId);
  }

  handle(event: Record<string, unknown>): void {
    const eventType = stringValue(event.event_type);
    if (this.terminalSeen) {
      throw new ProviderStreamProtocolError(
        'PROVIDER_STREAM_EVENT_AFTER_TERMINAL',
        this.terminalRef,
        `Google Interactions emitted ${eventType || 'an unknown event'} after terminal.`,
      );
    }
    if (eventType === 'interaction.created') {
      this.captureInteractionId(recordValue(event.interaction));
    } else if (eventType === 'step.start') {
      this.steps.start(integerValue(event.index), recordValue(event.step));
    } else if (eventType === 'step.delta') {
      this.steps.delta(integerValue(event.index), recordValue(event.delta));
    } else if (eventType === 'step.stop') {
      this.steps.stop(integerValue(event.index));
    } else if (eventType === 'interaction.requires_action') {
      this.finishInteraction(recordValue(event.interaction), 'toolUse');
    } else if (eventType === 'interaction.completed') {
      this.finishInteraction(recordValue(event.interaction));
    } else if (eventType === 'interaction.incomplete') {
      this.finishInteraction(recordValue(event.interaction), 'length');
    } else if (eventType === 'interaction.failed' || eventType === 'error') {
      throw createProviderStreamFailure(PROVIDER_API, {
        error: recordValue(event.error) ?? recordValue(recordValue(event.interaction)?.error),
        event,
        fallbackMessage: 'Google Interactions request failed.',
      });
    } else if (eventType === 'interaction.cancelled') {
      throw Object.assign(new Error('Google Interactions request was cancelled.'), { name: 'AbortError' });
    }
  }

  outcome(): GoogleInteractionsOutcome {
    return {
      terminalSeen: this.terminalSeen,
      sawOutput: this.steps.outputSeen(),
      finishReason: this.finishReason,
    };
  }

  private finishInteraction(interaction: Record<string, unknown> | null, forcedReason?: StopReason): void {
    if (this.steps.hasOpenSteps()) {
      throw new ProviderStreamProtocolError(
        'PROVIDER_STREAM_MALFORMED_FRAME',
        this.terminalRef,
        'Google Interactions ended with open steps.',
      );
    }
    this.captureInteractionId(interaction);
    const status = stringValue(interaction?.status);
    if (status === 'failed') {
      throw createProviderStreamFailure(PROVIDER_API, {
        error: recordValue(interaction?.error),
        event: interaction,
        fallbackMessage: 'Google Interactions request failed.',
      });
    }
    this.applyUsage(recordValue(interaction?.usage));
    const state = createProviderStateRef(this.requestPlan, this.interactionId);
    if (state) this.builder.setProviderState(state);
    this.finishReason =
      forcedReason ?? (status === 'incomplete' ? 'length' : this.steps.toolCallSeen() ? 'toolUse' : 'stop');
    this.terminalSeen = true;
  }

  private captureInteractionId(interaction: Record<string, unknown> | null): void {
    const id = stringValue(interaction?.id);
    if (!id) return;
    if (this.interactionId && this.interactionId !== id) {
      throw new ProviderStreamProtocolError(
        'PROVIDER_STREAM_MALFORMED_FRAME',
        this.terminalRef,
        'Google Interactions changed interaction id mid-stream.',
      );
    }
    this.interactionId = id;
  }

  private applyUsage(usage: Record<string, unknown> | null): void {
    if (usage) this.builder.setUsage(normalizeUsage(usage, INTERACTIONS_USAGE_FIELDS));
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function integerValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}
