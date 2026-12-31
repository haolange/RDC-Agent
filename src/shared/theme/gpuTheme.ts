import { sanitizeThemeChrome } from './sanitize';
import { isThemePresetId } from './presets';
import type { ThemeChromeConfig, ThemeVariant } from '../types/settings';

export const GPU_THEME_PREFIX = 'gpu-theme:';

export interface GpuThemePayload {
  presetId: string;
  variant: ThemeVariant;
  theme: {
    accent: string;
    surface: string;
    ink: string;
    contrast: number;
    fonts: { ui: string | null; code: string | null };
  };
}

/** Why a theme string was rejected; the renderer words each reason, `error` is the technical text. */
export type GpuThemeRejection = 'prefix' | 'json' | 'payload' | 'variant' | 'target';

export type GpuThemeParseResult =
  | { ok: true; payload: GpuThemePayload; chrome: ThemeChromeConfig }
  | { ok: false; reason: GpuThemeRejection; error: string };

export function serializeGpuTheme(chrome: ThemeChromeConfig, variant: ThemeVariant): string {
  const payload: GpuThemePayload = {
    presetId: chrome.presetId,
    variant,
    theme: {
      accent: chrome.accent,
      surface: chrome.surface,
      ink: chrome.ink,
      contrast: chrome.contrast,
      fonts: {
        ui: chrome.fonts.ui,
        code: chrome.fonts.code,
      },
    },
  };
  return `${GPU_THEME_PREFIX}${JSON.stringify(payload)}`;
}

export function parseGpuTheme(raw: string, expectedVariant?: ThemeVariant): GpuThemeParseResult {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(GPU_THEME_PREFIX)) {
    if (trimmed.startsWith('codex-theme-v1:')) {
      return { ok: false, reason: 'prefix', error: 'codex-theme-v1 is not supported; use gpu-theme:' };
    }
    return { ok: false, reason: 'prefix', error: 'Theme string must start with gpu-theme:' };
  }
  const jsonPart = trimmed.slice(GPU_THEME_PREFIX.length).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonPart);
  } catch {
    return { ok: false, reason: 'json', error: 'Invalid JSON after gpu-theme: prefix' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'payload', error: 'Theme payload must be an object' };
  }
  const record = parsed as Record<string, unknown>;
  const variant = record.variant === 'light' || record.variant === 'dark' ? record.variant : null;
  if (!variant) {
    return { ok: false, reason: 'variant', error: 'variant must be "light" or "dark"' };
  }
  if (expectedVariant && variant !== expectedVariant) {
    return {
      ok: false,
      reason: 'target',
      error: `Theme variant is ${variant}, but this Import targets ${expectedVariant}`,
    };
  }
  const theme = record.theme && typeof record.theme === 'object' ? (record.theme as Record<string, unknown>) : null;
  if (!theme) {
    return { ok: false, reason: 'payload', error: 'theme object is required' };
  }
  const presetId = isThemePresetId(record.presetId) ? record.presetId : 'gpu';
  const chrome = sanitizeThemeChrome(
    {
      presetId,
      accent: theme.accent,
      surface: theme.surface,
      ink: theme.ink,
      contrast: theme.contrast,
      fonts: theme.fonts,
    },
    variant,
  );
  return {
    ok: true,
    payload: {
      presetId: chrome.presetId,
      variant,
      theme: {
        accent: chrome.accent,
        surface: chrome.surface,
        ink: chrome.ink,
        contrast: chrome.contrast,
        fonts: chrome.fonts,
      },
    },
    chrome,
  };
}
