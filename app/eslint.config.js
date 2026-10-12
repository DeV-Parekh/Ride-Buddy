// @ts-check
const { defineConfig, globalIgnores } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');
const tseslint = require('typescript-eslint');
const globals = require('globals');

module.exports = defineConfig([
  globalIgnores([
    'dist/*',
    'android/*',
    'ios/*',
    '.expo/*',
    'coverage/*',
    'expo-env.d.ts',
    'modules/ride-engine/android/*',
    'modules/ride-engine/verify/*',
    'modules/ride-engine/plugin/build/*',
  ]),
  expoConfig,
  {
    files: ['*.config.js', '*.config.ts', 'jest.setup.ts', 'plugins/**/*.js', 'modules/ride-engine/plugin/**/*.js', 'scripts/**/*.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: __dirname } },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
    },
  },
  {
    files: ['jest.setup.ts', '**/*.test.{ts,tsx}', 'src/test/**'],
    languageOptions: { globals: globals.jest },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      // act(async () => { jest.advanceTimersByTime(…) }) is the idiom for flushing timers + effects
      '@typescript-eslint/require-await': 'off',
      'import/first': 'off',
    },
  },
]);
