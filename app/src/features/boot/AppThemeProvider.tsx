import { StatusBar } from 'expo-status-bar';
import type { ReactNode } from 'react';

import { useSettings } from '@/data/hooks';
import { resolveTheme, ThemeProvider } from '@/design/theme';
import { palettes } from '@/design/tokens';

/** Applies the rider's chosen app theme (Settings → Theme) to everything below it, including the status bar. */
export function AppThemeProvider({ children }: { children: ReactNode }) {
  const theme = resolveTheme(useSettings().data?.appTheme);
  return (
    <ThemeProvider scheme={theme}>
      <StatusBar style={palettes[theme].statusBar} />
      {children}
    </ThemeProvider>
  );
}
