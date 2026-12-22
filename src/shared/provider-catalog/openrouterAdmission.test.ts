import { describe, expect, it } from 'vitest';
import openrouterManifest from './manifests/surfaces/openrouter.json';

describe('OpenRouter manifest admission policy', () => {
  const discovery = (openrouterManifest as Record<string, unknown>).discovery as Record<string, unknown>;
  const admission = discovery.admission as Record<string, unknown>;

  it('has an admission section in discovery', () => {
    expect(admission).toBeDefined();
    expect(typeof admission).toBe('object');
  });

  it('allows top-tier providers', () => {
    const allowProviders = admission.allowProviders as string[];
    expect(allowProviders).toContain('openai');
    expect(allowProviders).toContain('anthropic');
    expect(allowProviders).toContain('google');
    expect(allowProviders).toContain('deepseek');
    expect(allowProviders).toContain('qwen');
    expect(allowProviders).toContain('mistralai');
    expect(allowProviders).toContain('x-ai');
    expect(allowProviders).toContain('moonshotai');
    expect(allowProviders).toContain('meta-llama');
    expect(allowProviders).toContain('thudm');
  });

  it('denies free/deprecated/legacy/experimental models', () => {
    const denyPatterns = admission.denyPatterns as string[];
    expect(denyPatterns).toContain(':free$');
    expect(denyPatterns).toContain('-deprecated$');
    expect(denyPatterns).toContain('-legacy$');
    expect(denyPatterns).toContain('-experimental$');
  });

  it('denies known low-quality/unknown providers', () => {
    const denyPatterns = admission.denyPatterns as string[];
    expect(denyPatterns.some((p) => p.includes('huggingfaceh4'))).toBe(true);
    expect(denyPatterns.some((p) => p.includes('gryphe'))).toBe(true);
    expect(denyPatterns.some((p) => p.includes('mancer'))).toBe(true);
  });

  it('requires tool-calling capability', () => {
    const requireCapabilities = admission.requireCapabilities as string[];
    expect(requireCapabilities).toContain('toolCalling');
  });

  it('requires explicit context window', () => {
    expect(admission.requireContextWindow).toBe(true);
  });

  it('excludes experimental models without a redundant deprecated flag', () => {
    expect(admission).not.toHaveProperty('excludeDeprecated');
    expect(admission.excludeExperimental).toBe(true);
  });
});
