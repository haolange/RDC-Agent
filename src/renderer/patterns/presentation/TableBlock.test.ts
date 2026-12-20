import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { TableBlock } from './TableBlock';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key, language: 'en' }) }));

it('aligns a column of numbers right, its heading with it, and leaves text columns left', () => {
  const html = renderToStaticMarkup(
    createElement(TableBlock, {
      view: {
        type: 'table',
        title: 'By agent',
        table: {
          columns: [
            { key: 'agent', label: 'Agent' },
            { key: 'calls', label: 'Calls' },
          ],
          rows: [
            ['General', 5],
            ['Verifier', null],
          ],
        },
      },
    }),
  );
  expect(html).toContain('<th scope="col">Agent</th>');
  expect(html).toContain('<th scope="col" class="is-numeric">Calls</th>');
  expect(html).toContain('<td class="is-numeric">5</td>');
});
