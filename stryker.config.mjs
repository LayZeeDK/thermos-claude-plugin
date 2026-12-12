import { muirProteusJsMutators } from '@muirjs/proteus-js';
import { muirProteusNodeMutators } from '@muirjs/proteus-node';

import base, { testFiles } from './stryker.base.mjs';

// Every opt-in and experimental tier too: the scripts are small, and a break of 100 turns each extra mutant into a
// test or a reasoned disable.
await muirProteusNodeMutators({ extended: true, experimental: true });
await muirProteusJsMutators({ extended: true, experimental: true });

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  mutate: ['.claude/skills/**/*.ts', 'tools/**/*.ts', ...testFiles.map((glob) => `!${glob}`)],
  incrementalFile: 'reports/stryker-incremental/src.json',
  htmlReporter: { fileName: 'reports/mutation/src.html' },
};
