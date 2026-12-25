// @vitest-environment happy-dom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { SimulationBlock } from './SimulationBlock';
import { PresentationSurfaceContext } from './presentationSurface';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it('uses bound inputs without exposing the expression or variable names in the answer or printout', () => {
  for (const mode of ['live', 'print'] as const) {
    const html = renderToStaticMarkup(
      createElement(
        PresentationSurfaceContext.Provider,
        { value: { sessionId: 'session', mode } },
        createElement(SimulationBlock, {
          path: 'budget',
          model: {
            type: 'simulation',
            title: 'Frame budget',
            controls: [{ name: 'ratio', label: 'Scale', min: 1, max: 4, initial: 2, step: 1 }],
            inputs: { fixedCost: { value: 8, format: 'milliseconds' } },
            series: [{ label: 'Total', unit: 'ms', expression: 'fixedCost + ratio ** 2' }],
          },
        }),
      ),
    );
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.body.textContent).toContain('chat.simulated');
    expect(doc.body.textContent).toContain('Scale');
    expect(doc.body.textContent).not.toContain('fixedCost');
    expect(doc.querySelector('details,summary,code')).toBeNull();
    if (mode === 'print') expect(doc.body.textContent).toContain('12ms');
    else expect(doc.querySelector('input[type=number]')?.getAttribute('aria-label')).toBe('Scale');
  }
});
