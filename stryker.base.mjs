// What the two Stryker configs share. It installs no mutators: each config installs its own, as the test-code
// mutators keep any production mutators installed before them.

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  appendPlugins: ['@muirjs/siryn-node-test'],
  testRunner: 'muir-siryn-node-test',
  muirSirynNodeTest: { testFiles: ['.claude/skills/**/*.test.ts', 'tools/**/*.test.ts'] },
  checkers: ['typescript'],
  // The progress reporter prints nothing without a terminal, as in CI.
  reporters: ['clear-text', process.env['CI'] ? 'progress-append-only' : 'progress', 'html'],
  thresholds: { high: 100, low: 100, break: 100 },
};
