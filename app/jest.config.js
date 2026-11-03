// Two projects: `ui` renders components (jest-expo preset, RN environment); `data` runs pure logic, SQLite migrations
// and repositories (better-sqlite3), the engine bridge with a fake native module and config-plugin tests in Node.
const transformIgnorePatterns = [
  'node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|@sentry/react-native|react-native-svg|victory-native|@shopify/react-native-skia|@shopify/flash-list|d3-.*|internmap|standard-navigation)',
];

const moduleNameMapper = {
  '^@/assets/(.*)$': '<rootDir>/assets/$1',
  '^@/(.*)$': '<rootDir>/src/$1',
  '^@ride-engine$': '<rootDir>/modules/ride-engine',
};

/** @type {import('jest').Config} */
module.exports = {
  cacheDirectory: '<rootDir>/.jest-cache',
  projects: [
    {
      displayName: 'ui',
      preset: 'jest-expo',
      testMatch: ['<rootDir>/src/**/*.test.tsx'],
      testPathIgnorePatterns: ['\\.perf\\.test\\.tsx$'],
      transformIgnorePatterns,
      moduleNameMapper,
      setupFiles: [
        '@shopify/react-native-skia/jestSetup.js',
        'react-native-gesture-handler/jestSetup.js',
        '<rootDir>/jest.setup.ts',
      ],
    },
    {
      // Render-count measurements with the React Compiler on, as in the APK (src/test/compilerTransformer.js).
      displayName: 'perf',
      preset: 'jest-expo',
      testMatch: ['<rootDir>/src/**/*.perf.test.tsx'],
      transform: { '\\.[jt]sx?$': '<rootDir>/src/test/compilerTransformer.js' },
      transformIgnorePatterns,
      moduleNameMapper,
      setupFiles: [
        '@shopify/react-native-skia/jestSetup.js',
        'react-native-gesture-handler/jestSetup.js',
        '<rootDir>/jest.setup.ts',
      ],
    },
    {
      displayName: 'data',
      preset: 'jest-expo',
      testEnvironment: 'node',
      testMatch: [
        '<rootDir>/src/**/*.test.ts',
        '<rootDir>/modules/ride-engine/src/**/*.test.ts',
        '<rootDir>/modules/ride-engine/plugin/**/*.test.{js,ts}',
        '<rootDir>/plugins/**/*.test.{js,ts}',
      ],
      transformIgnorePatterns,
      moduleNameMapper,
    },
  ],
};
