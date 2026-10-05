import { createContext, useContext, type ReactNode } from 'react';

import { palettes, type Palette, type SchemeName } from './tokens';

interface ThemeValue {
  scheme: SchemeName;
  colors: Palette;
}

const ThemeContext = createContext<ThemeValue>({ scheme: 'dark', colors: palettes.dark });

/** Provides a colour scheme to a subtree. The app root uses `dark`; the live screen may switch to a sunlight scheme. */
export function ThemeProvider({ scheme, children }: { scheme: SchemeName; children: ReactNode }) {
  return <ThemeContext.Provider value={{ scheme, colors: palettes[scheme] }}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}
