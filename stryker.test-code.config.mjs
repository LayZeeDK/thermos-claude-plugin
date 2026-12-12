import { muirProteusNodeTestMutators } from '@muirjs/proteus-node-test';

import base, { testFiles } from './stryker.base.mjs';

await muirProteusNodeTestMutators();

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  mutate: testFiles,
  incrementalFile: 'reports/stryker-incremental/test-code.json',
  htmlReporter: { fileName: 'reports/mutation/test-code.html' },
};
