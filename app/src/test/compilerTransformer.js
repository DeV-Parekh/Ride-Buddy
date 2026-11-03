/* global __dirname */
/**
 * Jest transformer for the `perf` project: the app's own sources (`src/`, `modules/`) are compiled with the React
 * Compiler exactly as Metro does for the APK (`experiments.reactCompiler: true` in app.config.ts sets the
 * `supportsReactCompiler` caller flag); node_modules use the stock jest-expo transform. Render counts measured under
 * this project therefore reflect the phone build, not an unoptimised test build.
 */
const path = require('node:path');
const babelJest = require('babel-jest').default;
const { resolveBabelOptions } = require('jest-expo/src/resolveBabelOptions');

const root = path.resolve(__dirname, '../..');
const base = resolveBabelOptions(root);
const plain = babelJest.createTransformer(base);
const compiled = babelJest.createTransformer({ ...base, caller: { ...base.caller, platform: 'android', supportsReactCompiler: true } });

const own = (file) => {
  const rel = path.relative(root, file);
  return !rel.startsWith('..') && !rel.split(path.sep).includes('node_modules') && /^(src|modules)[\\/]/.test(rel);
};

module.exports = {
  canInstrument: plain.canInstrument,
  getCacheKey: (src, file, opts) => `${own(file) ? 'rc:' : 'plain:'}${(own(file) ? compiled : plain).getCacheKey(src, file, opts)}`,
  process: (src, file, opts) => (own(file) ? compiled : plain).process(src, file, opts),
  processAsync: (src, file, opts) => (own(file) ? compiled : plain).processAsync(src, file, opts),
};
