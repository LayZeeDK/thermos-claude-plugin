// What the two Stryker configs share. It installs no mutators: each config installs its own, as the test-code
// mutators keep any production mutators installed before them.

/** The test files: the runner runs them, the test-code config mutates them, and the production config does not. */
export const testFiles = ['.claude/skills/**/*.test.ts', 'tools/**/*.test.ts'];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  appendPlugins: ['@muirjs/siryn-node-test'],
  testRunner: 'muir-siryn-node-test',
  muirSirynNodeTest: { testFiles },
  checkers: ['typescript'],
  // The progress reporter prints nothing without a terminal, as in CI.
  reporters: ['clear-text', process.env['CI'] ? 'progress-append-only' : 'progress', 'html'],
  thresholds: { high: 100, low: 100, break: 100 },
};
