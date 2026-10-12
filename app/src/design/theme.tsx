import { createContext, useContext, type ReactNode } from 'react';

import { DEFAULT_THEME, isThemeId, palettes, type Palette, type SchemeName, type ThemeId } from './tokens';

interface ThemeValue {
  /** The scheme in force for this subtree (an app theme, or a sunlight scheme on the live screen). */
  scheme: SchemeName;
  /** The rider's app theme, even inside a sunlight subtree, so screens can return to it. */
  appTheme: ThemeId;
  colors: Palette;
}

const ThemeContext = createContext<ThemeValue>({ scheme: DEFAULT_THEME, appTheme: DEFAULT_THEME, colors: palettes[DEFAULT_THEME] });

/** Resolves a stored theme value; anything unknown (older build, corrupted row) becomes the default theme. */
export function resolveTheme(v: unknown): ThemeId {
  return isThemeId(v) ? v : DEFAULT_THEME;
}

/**
 * Provides a colour scheme to a subtree. The app root passes the rider's theme; the live screen may switch to a
 * sunlight scheme. `appTheme` is inherited from the nearest parent unless given.
 */
export function ThemeProvider({ scheme, appTheme, children }: { scheme: SchemeName; appTheme?: ThemeId; children: ReactNode }) {
  const parent = useContext(ThemeContext);
  const app = appTheme ?? (isThemeId(scheme) ? scheme : parent.appTheme);
  return <ThemeContext.Provider value={{ scheme, appTheme: app, colors: palettes[scheme] }}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}
