import { expect, it } from 'vitest';
import { RETIRED_RIGHT_PANEL_DEFAULT_WIDTH, RIGHT_PANEL_DEFAULT_WIDTH } from '@shared/constants/layout';
import { createDefaultSettingsFile } from './settingsDefaults';
import { parseSettingsFile } from './settingsFileSchema';

const withRightPanel = (rightPanel: { collapsed: boolean; width: number; expandedWidth: number }) => {
  const file = createDefaultSettingsFile();
  return { ...file, layout: { ...file.layout, rightPanel } };
};

it('moves a right panel nobody resized from the retired default to the current one', () => {
  const stored = parseSettingsFile(
    withRightPanel({
      collapsed: false,
      width: RETIRED_RIGHT_PANEL_DEFAULT_WIDTH,
      expandedWidth: RETIRED_RIGHT_PANEL_DEFAULT_WIDTH,
    }),
  );
  expect(stored.layout.rightPanel).toEqual({
    collapsed: false,
    width: RIGHT_PANEL_DEFAULT_WIDTH,
    expandedWidth: RIGHT_PANEL_DEFAULT_WIDTH,
  });
});

it('keeps a collapsed panel collapsed while its remembered width follows the new default', () => {
  const stored = parseSettingsFile(
    withRightPanel({ collapsed: true, width: 0, expandedWidth: RETIRED_RIGHT_PANEL_DEFAULT_WIDTH }),
  );
  expect(stored.layout.rightPanel).toEqual({ collapsed: true, width: 0, expandedWidth: RIGHT_PANEL_DEFAULT_WIDTH });
});

it('leaves a width the person chose alone', () => {
  const stored = parseSettingsFile(withRightPanel({ collapsed: false, width: 400, expandedWidth: 400 }));
  expect(stored.layout.rightPanel).toEqual({ collapsed: false, width: 400, expandedWidth: 400 });
});
