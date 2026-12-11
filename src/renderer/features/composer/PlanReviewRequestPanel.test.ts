// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PlanReviewRequestPanel } from './PlanReviewRequestPanel';
import { planReviewRequestKey, type PendingPlanReviewRequest } from './planReviewRequestModel';
import type { CapabilityResolutionState } from '../../lib/capabilityResolution';
const continuation = { send: vi.fn(), prefill: vi.fn() };

const mock = vi.hoisted(() => ({
  language: 'en' as 'en' | 'zh-CN',
  stop: vi.fn(),
  submit: vi.fn(),
  capabilityState: { status: 'ready' } as CapabilityResolutionState,
  modelSave: (_state: { saving: boolean; error?: string }) => {},
}));
vi.mock('../../services/planReviewService', () => ({ cancelPlanReview: mock.stop }));
vi.mock('./usePlanReviewSubmit', () => ({ usePlanReviewSubmit: () => mock.submit }));
vi.mock('./ComposerTurnControlsContext', () => ({
  useComposerTurnControls: () => ({ capabilityState: mock.capabilityState }),
}));
vi.mock('./ComposerModelEffortControl', () => ({
  ComposerModelEffortControl: (props: { onSaveStateChange: typeof mock.modelSave }) => {
    mock.modelSave = props.onSaveStateChange;
    return createElement('button', null, 'Model');
  },
}));
vi.mock('../../i18n', () => ({ useI18n: () => ({ language: mock.language, t: (key: string) => key }) }));
let root: Root;
let host: HTMLDivElement;
const request: PendingPlanReviewRequest = {
  reviewId: 'review',
  agentId: 'debugger',
  recovered: false,
  sessionId: 's',
  turnId: 't',
  toolCallId: 'c',
  planReview: {
    planId: 'p',
    revision: 1,
    uri: 'session://plans/plan.md',
    hash: 'h',
    title: 'Do not repeat title',
    summary: ['Do not repeat summary'],
    sections: [],
    status: 'awaiting',
    handoffOptions: [
      { agent: 'general', label: 'Execute' },
      { agent: 'custom', label: 'Review with custom' },
    ],
  },
};
const render = (value = request) =>
  act(async () => {
    if (value.planReview.revision !== request.planReview.revision)
      value = { ...value, reviewId: `review-${value.planReview.revision}` };
    root.render(
      createElement(PlanReviewRequestPanel, {
        key: planReviewRequestKey(value),
        request: value,
        agentId: 'debugger',
        currentSession: null,
        continuation,
      }),
    );
  });
const click = (selector: string) =>
  act(async () => {
    host.querySelector<HTMLButtonElement>(selector)!.click();
  });
beforeEach(() => {
  mock.language = 'en';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  mock.submit.mockReset().mockResolvedValue(undefined);
  mock.stop.mockReset().mockResolvedValue(undefined);
  mock.capabilityState = { status: 'ready' } as CapabilityResolutionState;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  host.remove();
});

it.each<CapabilityResolutionState>([
  { status: 'loading' },
  { status: 'unconfirmed' },
  { status: 'unavailable', reason: 'model-unavailable', message: 'Selected model is not executable' },
  { status: 'error', message: 'Discovery failed' },
  { status: 'refreshing' } as CapabilityResolutionState,
])('approves on a $status catalog copy without naming that state', async (state) => {
  mock.capabilityState = state;
  await render();
  expect(host.textContent).not.toContain('composer.effort.capability');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await click('.handoff-action-row__button');
  expect(mock.submit).toHaveBeenCalledOnce();
});

it('names the reason at the action when main refuses the route, keeping the plan open', async () => {
  mock.submit.mockRejectedValueOnce(new Error('MODEL_TOOLS_UNSUPPORTED: provider/model toolCalling is unsupported.'));
  await render();
  await click('.handoff-action-row__button');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="plan-review-request-panel"]')).not.toBeNull();
  expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(false);
});

it('holds approval only while no model is chosen, and says so', async () => {
  mock.capabilityState = { status: 'unconfigured' };
  await render();
  expect(host.textContent).toContain('composer.effort.capabilityUnconfigured');
  expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(true);
});

it('preserves distinct declared captions for actions with the same General target', async () => {
  await render({
    ...request,
    planReview: {
      ...request.planReview,
      handoffOptions: [
        { agent: 'general', label: 'Implement Plan' },
        { agent: 'general', label: 'Inspect evidence' },
      ],
    },
  });
  const buttons = host.querySelectorAll<HTMLButtonElement>('.handoff-action-row__button');
  expect([...buttons].map((button) => button.textContent)).toEqual(['Implement Plan', 'Inspect evidence']);
  await click('.handoff-action-row__button');
  expect(mock.submit).toHaveBeenCalledWith(expect.anything(), {
    kind: 'approve',
    handoff: { agent: 'general', label: 'Implement Plan' },
  });
});

it('uses frozen translations for any target and submits only its original identity', async () => {
  const option = { agent: 'custom', label: 'Review', labelTranslations: { 'zh-CN': '审阅计划' } };
  const value = { ...request, planReview: { ...request.planReview, handoffOptions: [option] } };
  await render(value);
  expect(host.querySelector('.handoff-action-row__button')?.textContent).toBe('Review');
  mock.language = 'zh-CN';
  await render(value);
  expect(host.querySelector('.handoff-action-row__button')?.textContent).toBe('审阅计划');
  await click('.handoff-action-row__button');
  expect(mock.submit).toHaveBeenCalledExactlyOnceWith(value, {
    kind: 'approve',
    handoff: { agent: 'custom', label: 'Review' },
  });
  expect(option.label).toBe('Review');
});

it('starts compact, offers every declared target and submits the selected one exactly once', async () => {
  let finish!: () => void;
  mock.submit.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await render();
  expect(host.textContent).not.toContain('Do not repeat');
  expect(host.querySelector('textarea')).not.toBeNull();
  expect(host.querySelector('.handoff-action-row__number')).toBeNull();
  const buttons = host.querySelectorAll<HTMLButtonElement>('.handoff-action-row__button');
  expect(buttons).toHaveLength(2);
  await act(async () => {
    buttons[1].click();
    buttons[1].click();
  });
  expect(mock.submit).toHaveBeenCalledExactlyOnceWith(request, {
    kind: 'approve',
    handoff: request.planReview.handoffOptions[1],
  });
  expect(buttons[0].disabled).toBe(true);
  await act(async () => finish());
});

it('renders a single declared target without numbering or an invented alternative', async () => {
  await render({
    ...request,
    planReview: { ...request.planReview, handoffOptions: request.planReview.handoffOptions.slice(0, 1) },
  });
  expect(host.querySelectorAll('.handoff-action-row__button')).toHaveLength(1);
  expect(host.textContent).not.toContain('Review with custom');
  expect(host.querySelector('.handoff-action-row__number')).toBeNull();
});
it('stops an awaiting plan without approving its handoff', async () => {
  let finish!: () => void;
  const onStop = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  mock.stop.mockImplementation(onStop);
  await act(async () =>
    root.render(
      createElement(PlanReviewRequestPanel, { request, agentId: 'debugger', currentSession: null, continuation }),
    ),
  );
  const stop = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.getAttribute('aria-label') === 'chat.planReviewStop',
  )!;
  await act(async () => {
    stop.click();
    stop.click();
  });
  expect(onStop).toHaveBeenCalledTimes(1);
  expect(mock.submit).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(true);
  await act(async () => finish());
});
it('always offers revisions, disallows empty feedback and preserves it on failed submission', async () => {
  await render();
  const textarea = host.querySelector('textarea')!;
  expect(host.querySelector<HTMLButtonElement>('.composer-plan-review__revision button')!.disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '  Clarify inputs  ');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  mock.submit.mockRejectedValueOnce(new Error('Retry available'));
  await click('.composer-plan-review__revision button');
  expect(mock.submit).toHaveBeenCalledWith(request, { kind: 'reject', feedback: 'Clarify inputs' });
  expect(textarea.value).toBe('  Clarify inputs  ');
  // The alert leads with a human sentence; the raw reason stays under diagnostics.
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('app.error.actionFailed');
  expect(host.querySelector('[role=\"alert\"] button[aria-label=\"app.copyDetails\"]')).not.toBeNull();
  await click('.composer-plan-review__revision button');
  expect(mock.submit).toHaveBeenCalledTimes(2);
});
it.each(['session', 'revision'])(
  'resets editor/error and ignores the previous request failure after %s replacement',
  async (change) => {
    let fail!: (error: Error) => void;
    mock.submit.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    await render();
    await click('.handoff-action-row__button');
    await render({
      ...request,
      sessionId: change === 'session' ? 'other' : 's',
      planReview: { ...request.planReview, revision: change === 'revision' ? 2 : 1 },
    });
    await act(async () => fail(new Error('Old request failed')));
    expect(host.querySelector('textarea')!.value).toBe('');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(false);
  },
);

it('shows the observed-evidence scope note only when debugger or optimizer overrides causal verification', async () => {
  await render({
    ...request,
    planReview: {
      ...request.planReview,
      investigationMission: 'debugger',
      verificationTarget: 'observed_evidence',
    },
  });
  expect(host.querySelector('[data-testid="plan-review-scope-note"]')?.textContent).toContain(
    'chat.planReviewObservedEvidenceNote',
  );

  await render({
    ...request,
    planReview: {
      ...request.planReview,
      investigationMission: 'analyzer',
      verificationTarget: 'observed_evidence',
    },
  });
  expect(host.querySelector('[data-testid="plan-review-scope-note"]')).toBeNull();

  await render({
    ...request,
    planReview: {
      ...request.planReview,
      investigationMission: 'debugger',
      verificationTarget: 'causal_counterfactual',
    },
  });
  expect(host.querySelector('[data-testid="plan-review-scope-note"]')).toBeNull();
});

it('shows what the frozen plan owes and its independent review only when the contract carries them', async () => {
  await render({
    ...request,
    planReview: {
      ...request.planReview,
      investigationMission: 'analyzer',
      requiredOutputs: ['Which pass writes the hair mask.', 'What the mask feeds.'],
      independentReview: { profileId: 'verifier' },
    },
  });
  const owed = host.querySelector('[data-testid="plan-review-required-outputs"]');
  expect(owed?.textContent).toContain('chat.planReviewRequiredOutputs');
  expect([...(owed?.querySelectorAll('li') ?? [])].map((item) => item.textContent)).toEqual([
    'Which pass writes the hair mask.',
    'What the mask feeds.',
  ]);
  expect(host.querySelector('[data-testid="plan-review-independent-review"]')?.textContent).toBe(
    'chat.planReviewIndependentReview',
  );
  expect(host.textContent).not.toContain('verifier');

  await render();
  expect(host.querySelector('[data-testid="plan-review-required-outputs"]')).toBeNull();
  expect(host.querySelector('[data-testid="plan-review-independent-review"]')).toBeNull();
});

it('holds approval while a model saves, retains failures and still allows stop', async () => {
  const onStop = vi.fn(async () => {});
  mock.stop.mockImplementation(onStop);
  await act(async () =>
    root.render(
      createElement(PlanReviewRequestPanel, {
        request,
        agentId: 'debugger',
        currentSession: null,
        continuation,
      }),
    ),
  );
  await act(async () => mock.modelSave({ saving: true }));
  await click('.handoff-action-row__button');
  expect(mock.submit).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(true);
  const stop = [...host.querySelectorAll('button')].find(
    (button) => button.getAttribute('aria-label') === 'chat.planReviewStop',
  )!;
  await act(async () => stop.click());
  expect(onStop).toHaveBeenCalledOnce();
  await act(async () => mock.modelSave({ saving: false, error: 'Save failed' }));
  // The alert leads with a human sentence; the raw reason stays under diagnostics.
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('app.error.saveFailed');
  expect(host.querySelector('[role=\"alert\"] button[aria-label=\"app.copyDetails\"]')).not.toBeNull();
  expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(true);
});

it('submits Enter once while Shift+Enter and IME remain editing input', async () => {
  await render();
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '  Revise scope  ');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  for (const options of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
    await act(async () =>
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options })),
    );
  }
  expect(mock.submit).not.toHaveBeenCalled();
  let finish!: () => void;
  mock.submit.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(mock.submit).toHaveBeenCalledExactlyOnceWith(request, { kind: 'reject', feedback: 'Revise scope' });
  await act(async () => finish());
});

it('locks decisions while an approval and its continuation are in flight, without locking a new revision', async () => {
  await render();
  let finish!: () => void;
  mock.submit.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await click('.handoff-action-row__button');
  expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(true);
  expect(host.querySelector('[role="status"]')?.textContent).toBe('composer.handoff.confirming');
  await click('.handoff-action-row__button');
  expect(mock.submit).toHaveBeenCalledOnce();
  await render({ ...request, planReview: { ...request.planReview, revision: 2 } });
  expect(host.querySelector<HTMLButtonElement>('.handoff-action-row__button')!.disabled).toBe(false);
  await act(async () => finish());
});
