import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * What one of the app's stores keeps on this computer, read when Settings opens; clearing replaces the summary with
 * what is left. `read` and `clear` are module functions, so the summary is read once per mount.
 */
export function useStoredFilesSummary<T>(
  read: () => Promise<T>,
  clear: () => Promise<T>,
  onClearFailed: (error: unknown) => void,
) {
  const [summary, setSummary] = useState<T | null>(null);
  const [clearing, setClearing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    void read()
      .then((value) => {
        if (mounted.current) setSummary(value);
      })
      .catch((error: unknown) => console.warn('[settings] stored files could not be measured', error));
    return () => {
      mounted.current = false;
    };
  }, [read]);
  const clearFiles = useCallback(async () => {
    setClearing(true);
    try {
      const left = await clear();
      if (mounted.current) setSummary(left);
    } catch (error) {
      onClearFailed(error);
    } finally {
      if (mounted.current) setClearing(false);
    }
  }, [clear, onClearFailed]);
  return { summary, clearing, clear: clearFiles };
}
