import { Slot } from 'expo-router';
import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { View } from 'react-native';

import { useTheme } from '@/design/theme';
import { palettes, THEME_IDS } from '@/design/tokens';
import { AppThemeProvider } from '@/features/boot/AppThemeProvider';
import SettingsScreen from '@/features/settings/SettingsScreen';
import ThemeSettingsScreen from '@/features/settings/ThemeSettingsScreen';
import { createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

/** Exposes the theme in force so the test can see the whole app recolour. */
function ThemeProbe() {
  const { scheme, colors } = useTheme();
  return <View testID="probe" accessibilityLabel={scheme} style={{ backgroundColor: colors.bg }} />;
}

function routes(app: TestApp) {
  const { Wrapper } = app;
  return {
    _layout: {
      default: () => (
        <Wrapper>
          <AppThemeProvider>
            <ThemeProbe />
            <Slot />
          </AppThemeProvider>
        </Wrapper>
      ),
    },
    index: SettingsScreen,
    'settings/theme': ThemeSettingsScreen,
  };
}

describe('rider-selectable theme', () => {
  it('lists every theme, applies the pick app-wide at once and persists it', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app), { initialUrl: '/settings/theme' });
    await eventually(() => expect(screen.getByTestId('theme-ignition')).toBeTruthy());
    for (const id of THEME_IDS) expect(screen.getByTestId(`theme-${id}`)).toBeTruthy();
    expect(screen.getByTestId('probe').props.accessibilityLabel).toBe('ignition');
    expect(screen.getByTestId('theme-ignition').props.accessibilityState).toMatchObject({ checked: true });

    await fireEvent.press(screen.getByTestId('theme-nitro'));
    await eventually(() => expect(screen.getByTestId('probe').props.accessibilityLabel).toBe('nitro'));
    expect(screen.getByTestId('probe').props.style).toMatchObject({ backgroundColor: palettes.nitro.bg });
    expect(screen.getByTestId('theme-nitro').props.accessibilityState).toMatchObject({ checked: true });
    await eventually(async () => expect(await app.services.settings.get('appTheme')).toBe('nitro'));
    app.db.close();
  });

  it('shows the chosen theme on the settings hub', async () => {
    const app = await createTestApp();
    await app.services.settings.set('appTheme', 'monsoon');
    await renderRouter(routes(app), { initialUrl: '/' });
    await eventually(() => expect(screen.getByText('Monsoon')).toBeTruthy());
    expect(screen.getByTestId('probe').props.accessibilityLabel).toBe('monsoon');
    app.db.close();
  });

  it('falls back to the default theme for an unknown stored value', async () => {
    const app = await createTestApp();
    await app.db.run("INSERT INTO settings (key, value_json, updated_at) VALUES ('appTheme', '\"dark\"', '2026-01-01')", []);
    await renderRouter(routes(app), { initialUrl: '/settings/theme' });
    await eventually(() => expect(screen.getByTestId('theme-ignition').props.accessibilityState).toMatchObject({ checked: true }));
    expect(screen.getByTestId('probe').props.accessibilityLabel).toBe('ignition');
    app.db.close();
  });
});
