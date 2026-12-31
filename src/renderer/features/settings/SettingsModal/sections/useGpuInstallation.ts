import { useEffect, useRef, useState } from 'react';
import {
  detectGpuInstallations,
  resolveGpuInstallation,
  selectGpuInstallation,
  validateGpuInstallation,
} from '../../../../platform/gpuInstallation';
import { useAppSettingsStore } from '../../../../stores/appSettingsStore';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type { GpuInstallationCandidate } from '@shared/types/gpuInstallation';
import type { ToolRuntimeSummary } from '@shared/types/tool';

export function useGpuInstallation(draft: GpuCliInvokerSettings, onApplied: (settings: GpuCliInvokerSettings) => void) {
  const revision = useRef(0);
  const [root, setRoot] = useState(draft.workingDirectory);
  const [candidates, setCandidates] = useState<GpuInstallationCandidate[]>([]);
  const [operation, setOperation] = useState<'detect' | 'select' | 'apply' | null>(null);
  const [summary, setSummary] = useState<ToolRuntimeSummary | null>(null);
  const [error, setError] = useState('');
  const [detected, setDetected] = useState(false);
  useEffect(() => {
    const id = revision.current;
    if (draft.command && !draft.workingDirectory) {
      void detectGpuInstallations()
        .then((found) => {
          const configured = found.find((candidate) => candidate.source === 'configured');
          if (revision.current === id && configured) setRoot(configured.root);
        })
        .catch((cause: unknown) => {
          // Explicit detection reports errors in the panel; existing invalid bindings remain visible.
          console.warn('[settings] could not detect RenderDoc installations', cause);
        });
    }
    return () => {
      revision.current += 1;
    };
    // The modal owns one draft lifetime. Later selections must not be replaced by persisted settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const run = async (name: NonNullable<typeof operation>, action: (current: () => boolean) => Promise<void>) => {
    const id = ++revision.current;
    setOperation(name);
    setError('');
    setSummary(null);
    const current = () => revision.current === id;
    try {
      await action(current);
    } catch (failure) {
      if (current()) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (current()) setOperation(null);
    }
  };
  const invalidate = () => {
    revision.current += 1;
    setOperation(null);
    setError('');
    setSummary(null);
  };
  return {
    root,
    candidates,
    busy: operation !== null,
    operation,
    summary,
    error,
    detected,
    invalidate,
    choose: (value: string) =>
      run('select', async (current) => {
        const result = await resolveGpuInstallation({
          root: value,
          noProgressTimeoutMs: draft.noProgressTimeoutMs,
          env: draft.env,
        });
        if (current()) setRoot(result.workingDirectory);
      }),
    detect: () =>
      run('detect', async (current) => {
        const result = await detectGpuInstallations();
        if (current()) {
          setCandidates(result);
          setDetected(true);
        }
      }),
    select: () =>
      run('select', async (current) => {
        const selected = await selectGpuInstallation();
        if (!selected || !current()) return;
        const resolved = await resolveGpuInstallation({
          root: selected,
          noProgressTimeoutMs: draft.noProgressTimeoutMs,
          env: draft.env,
        });
        if (current()) setRoot(resolved.workingDirectory);
      }),
    apply: () =>
      run('apply', async (current) => {
        const result = await validateGpuInstallation({
          root,
          noProgressTimeoutMs: draft.noProgressTimeoutMs,
          env: draft.env,
        });
        if (!current()) return;
        const saved = await useAppSettingsStore
          .getState()
          .patchSettings([{ op: 'tooling', value: { gpuCli: result.settings } }]);
        if (!current()) return;
        onApplied(saved.tooling.gpuCli);
        setSummary(result.summary);
      }),
  };
}
