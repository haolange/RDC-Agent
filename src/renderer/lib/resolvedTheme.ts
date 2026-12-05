import type { AppTheme, ResolvedTheme } from '@shared/types/settings';

/** The theme the window draws: the chosen one, or the system's while the choice follows the system. */
export function resolveTheme(theme: AppTheme, systemTheme: ResolvedTheme): ResolvedTheme {
  return theme === 'system' ? systemTheme : theme;
}
