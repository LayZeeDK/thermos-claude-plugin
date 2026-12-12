import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { labelRuns, parseVerdicts, pool, scoreDiff, scrub, type Row, type Verdicts } from './judging.ts';

describe('scrub', () => {
  muirTestEach([
    ['`thermos:thermo-nuclear-reviewer` found', 'a reviewer found'],
    ['thermos-experimental:claude-thermo-nuclear-code-quality-reviewer said', 'a reviewer said'],
    ['the claude-thermo-nuclear-review rubric', 'the a reviewer rubric'],
    ['`thermo-nuclear-reviewer` said', 'a reviewer said'],
    ['Thermo-Nuclear Code Quality Reviewer: ok', 'Review: ok'],
    ['thermonuclear review done', 'Review done'],
    ['thermo nuclear', 'Review'],
    ['Ran Thermos and thermos-claude and thermos-experimental', 'Ran the review and the review and the review'],
    ['thermostat stays', 'thermostat stays'],
  ])('%j -> %j', (input, expected) => {
    assert.equal(scrub(input), expected);
  });
});

describe('labelRuns', () => {
  it('labels every run once, the same way whatever the input order', () => {
    const ids = ['a/1', 'b/1', 'c/1', 'd/1'];
    const labelled = labelRuns(ids);

    assert.deepEqual(labelRuns([...ids].reverse()), labelled);
    assert.deepEqual(labelled.map(([label]) => label), ['R01', 'R02', 'R03', 'R04']);
    assert.deepEqual(labelled.map(([, id]) => id), ['a/1', 'd/1', 'b/1', 'c/1']);
    assert.equal(labelRuns(Array.from({ length: 12 }, (_, index) => `r${index}`))[9]?.[0], 'R10');
  });
});

const VERDICTS: Verdicts = {
  issues: [
    { id: 'I1', verdict: 'CONFIRMED', severity: 'high' },
    { id: 'I2', verdict: 'CONFIRMED', severity: 'medium' },
    { id: 'I3', verdict: 'CONFIRMED', severity: 'low' },
    { id: 'I4', verdict: 'REFUTED', severity: null },
    { id: 'I5', verdict: 'UNVERIFIABLE', severity: null },
  ],
  runs: {
    R01: { findings: 5, issues: ['I1', 'I3', 'I4', 'I5', 'I1'], claimed: { I1: 'medium', I3: 'low', I4: 'high', I5: 'high' } },
    R02: { findings: 1, issues: ['I2'], claimed: { I2: 'high' } },
  },
};

describe('scoreDiff', () => {
  it('counts confirmed, medium+ and refuted issues and their weights per run', () => {
    assert.deepEqual(scoreDiff(VERDICTS, { R01: 'x/thermos/opus/run-1', R02: 'x/thermos-claude/opus/run-1' }), [
      {
        id: 'x/thermos/opus/run-1',
        findings: 5,
        confirmed: 2,
        mediumPlus: 1,
        mediumPlusTotal: 2,
        refuted: 1,
        wConfirmed: 4,
        wTotal: 6,
        claimedConfirmed: 3,
        claimedRefuted: 3,
      },
      {
        id: 'x/thermos-claude/opus/run-1',
        findings: 1,
        confirmed: 1,
        mediumPlus: 1,
        mediumPlusTotal: 2,
        refuted: 0,
        wConfirmed: 2,
        wTotal: 6,
        claimedConfirmed: 3,
        claimedRefuted: 0,
      },
    ]);
  });

  it('refuses a label with no run and an unknown issue', () => {
    assert.throws(() => scoreDiff(VERDICTS, { R01: 'x/a/m/run-1' }), { message: 'no run for label R02' });
    assert.throws(() => scoreDiff({ issues: [], runs: { R01: { findings: 1, issues: ['I9'], claimed: {} } } }, { R01: 'x' }), {
      message: 'R01 names unknown issue I9',
    });
  });

  it('refuses mapped labels the verdicts leave out', () => {
    assert.throws(() => scoreDiff(VERDICTS, { R01: 'a', R02: 'b', R03: 'c' }), { message: 'no verdicts for R03' });
    assert.throws(() => scoreDiff(VERDICTS, { R01: 'a', R02: 'b', R03: 'c', R04: 'd' }), { message: 'no verdicts for R03, R04' });
  });

  it('refuses a confirmed or refuted issue with no claimed severity', () => {
    const issues = VERDICTS.issues;

    assert.throws(() => scoreDiff({ issues, runs: { R01: { findings: 1, issues: ['I2'], claimed: {} } } }, { R01: 'x' }), {
      message: 'R01 claims no severity for I2',
    });
    assert.throws(() => scoreDiff({ issues, runs: { R01: { findings: 1, issues: ['I4'], claimed: {} } } }, { R01: 'x' }), {
      message: 'R01 claims no severity for I4',
    });
  });
});

describe('parseVerdicts', () => {
  it('reads a valid file', () => {
    assert.deepEqual(parseVerdicts(JSON.stringify({ diff: 'x', ...VERDICTS })), VERDICTS);
  });

  muirTestEach([
    [[], 'verdicts: expected issues and runs'],
    [{ issues: {}, runs: {} }, 'verdicts: expected issues and runs'],
    [{ issues: [], runs: [] }, 'verdicts: expected issues and runs'],
    [{ issues: [{ verdict: 'REFUTED', severity: null }], runs: {} }, 'issues[0]: expected an object with an id'],
    [{ issues: ['I1'], runs: {} }, 'issues[0]: expected an object with an id'],
    [{ issues: [null], runs: {} }, 'issues[0]: expected an object with an id'],
    [{ issues: [{ id: 'I1', verdict: 'CONFIRMED', severity: null }], runs: {} }, 'issues[0]: a CONFIRMED issue needs a severity, any other verdict a null one'],
    [{ issues: [{ id: 'I1', verdict: 'CONFIRMED', severity: 'major' }], runs: {} }, 'issues[0]: a CONFIRMED issue needs a severity, any other verdict a null one'],
    [{ issues: [{ id: 'I1', verdict: 'REFUTED', severity: 'low' }], runs: {} }, 'issues[0]: a CONFIRMED issue needs a severity, any other verdict a null one'],
    [{ issues: [{ id: 'I1', verdict: 'UNVERIFIABLE' }], runs: {} }, 'issues[0]: a CONFIRMED issue needs a severity, any other verdict a null one'],
    [{ issues: [{ id: 'I1', verdict: 'OK', severity: null }], runs: {} }, 'issues[0]: a CONFIRMED issue needs a severity, any other verdict a null one'],
    [{ issues: [], runs: { R01: 1 } }, 'runs.R01: expected an object'],
    [{ issues: [], runs: { R01: { issues: [], claimed: {} } } }, 'runs.R01: expected findings, issues and claimed'],
    [{ issues: [], runs: { R01: { findings: 1, issues: 'I1', claimed: {} } } }, 'runs.R01: expected findings, issues and claimed'],
    [{ issues: [], runs: { R01: { findings: 1, issues: [1], claimed: {} } } }, 'runs.R01: expected findings, issues and claimed'],
    [{ issues: [], runs: { R01: { findings: 1, issues: [] } } }, 'runs.R01: expected findings, issues and claimed'],
    [{ issues: [], runs: { R01: { findings: 1, issues: [], claimed: { I1: 'low', I2: 'nit' } } } }, 'runs.R01: a claimed severity is not high, medium or low'],
  ])('rejects %j', (value, message) => {
    assert.throws(() => parseVerdicts(JSON.stringify(value)), { message });
  });
});

function row(id: string, values: Partial<Row>): Row {
  return { id, findings: 0, confirmed: 0, mediumPlus: 0, mediumPlusTotal: 0, refuted: 0, wConfirmed: 0, wTotal: 0, claimedConfirmed: 0, claimedRefuted: 0, ...values };
}

describe('pool', () => {
  it('sums rows per arm and model, sorted by cell', () => {
    assert.deepEqual(
      pool([
        row('d1/thermos/opus/run-1', { mediumPlus: 1, mediumPlusTotal: 2, wConfirmed: 3, wTotal: 6, claimedConfirmed: 2, claimedRefuted: 2 }),
        row('d2/thermos/opus/run-1', { mediumPlus: 2, mediumPlusTotal: 2, wConfirmed: 3, wTotal: 4, claimedConfirmed: 4, claimedRefuted: 0 }),
        row('d1/thermos-claude/opus/run-1', {}),
        row('d1/thermos/sonnet/run-1', { wTotal: 5, claimedRefuted: 1 }),
      ]),
      [
        { cell: 'thermos-claude/opus', runs: 1, mediumPlus: 0, mediumPlusTotal: 0, weightedRecall: null, weightedPrecision: null },
        { cell: 'thermos/opus', runs: 2, mediumPlus: 3, mediumPlusTotal: 4, weightedRecall: 0.6, weightedPrecision: 0.75 },
        { cell: 'thermos/sonnet', runs: 1, mediumPlus: 0, mediumPlusTotal: 0, weightedRecall: 0, weightedPrecision: 0 },
      ],
    );
  });
});
