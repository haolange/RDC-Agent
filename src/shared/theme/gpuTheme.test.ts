import { describe, expect, it } from 'vitest';
import { parseGpuTheme, serializeGpuTheme } from './gpuTheme';

const chrome = {
  presetId: 'gpu' as const,
  accent: '#33d1ff',
  surface: '#101418',
  ink: '#e8eef5',
  contrast: 45,
  fonts: { ui: null, code: null },
};

describe('gpuTheme', () => {
  it('round-trips serialize/parse', () => {
    const encoded = serializeGpuTheme(chrome, 'dark');
    expect(encoded.startsWith('gpu-theme:')).toBe(true);
    const parsed = parseGpuTheme(encoded, 'dark');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.variant).toBe('dark');
      expect(parsed.chrome.accent).toBe('#33d1ff');
    }
  });

  it('rejects unsupported prefixes and bad payloads', () => {
    expect(parseGpuTheme('codex-theme-v1:{}').ok).toBe(false);
    expect(parseGpuTheme('nope').ok).toBe(false);
    expect(parseGpuTheme('gpu-theme:{').ok).toBe(false);
    expect(parseGpuTheme('gpu-theme:null').ok).toBe(false);
    expect(parseGpuTheme('gpu-theme:{"variant":"neon"}').ok).toBe(false);
    expect(parseGpuTheme('gpu-theme:{"variant":"light"}', 'dark').ok).toBe(false);
    expect(parseGpuTheme('gpu-theme:{"variant":"dark"}').ok).toBe(false);
  });
});
