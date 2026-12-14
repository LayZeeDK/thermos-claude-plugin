import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { ARMS, ROUNDS, change, isLimitStop, parseCases, planRuns, prompt, scope, type Case } from './matrix.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'x1',
    repo: 'org/repo.js',
    change: 'PR #7',
    base: SHA_A,
    head: SHA_B,
    commits: 2,
    rounds: ['default'],
    ...overrides,
  };
}

function aCase(overrides: Partial<Case> = {}): Case {
  return { key: 'x1', repo: 'org/repo', change: 'PR #7', base: SHA_A, head: SHA_B, commits: 1, rounds: ['default', 'low'], ...overrides };
}

describe('parseCases', () => {
  it('reads a valid list, keeping install only when given', () => {
    const cases = parseCases(JSON.stringify([entry(), entry({ key: 'x2', install: 'npm ci', rounds: ['default', 'low'] })]));

    assert.deepEqual(cases, [
      { key: 'x1', repo: 'org/repo.js', change: 'PR #7', base: SHA_A, head: SHA_B, commits: 2, rounds: ['default'] },
      { key: 'x2', repo: 'org/repo.js', change: 'PR #7', base: SHA_A, head: SHA_B, commits: 2, install: 'npm ci', rounds: ['default', 'low'] },
    ]);
    assert.equal('install' in cases[0]!, false);
  });

  it('reads the committed cases', () => {
    const cases = parseCases(readFileSync(join(import.meta.dirname, 'cases.json'), 'utf8'));

    assert.equal(planRuns(cases, 'default', ROUNDS).length, 56);
    assert.equal(planRuns(cases, 'low', ROUNDS).length, 36);
  });

  muirTestEach([
    ['{}', 'cases: expected a list'],
    ['[1]', 'cases[0]: expected an object'],
    ['[[]]', 'cases[0]: expected an object'],
    ['[null]', 'cases[0]: expected an object'],
    [JSON.stringify([entry({ key: 'X1' })]), 'cases[0]: key must match /^[a-z0-9]+$/'],
    [JSON.stringify([entry({ key: 'x1 ' })]), 'cases[0]: key must match /^[a-z0-9]+$/'],
    [JSON.stringify([entry({ key: 7 })]), 'cases[0]: key must match /^[a-z0-9]+$/'],
    [JSON.stringify([entry({ repo: 'org' })]), 'cases[0]: repo must match /^[\\w.-]+\\/[\\w.-]+$/'],
    [JSON.stringify([entry({ repo: 'org/r x' })]), 'cases[0]: repo must match /^[\\w.-]+\\/[\\w.-]+$/'],
    [JSON.stringify([entry({ repo: ' org/r' })]), 'cases[0]: repo must match /^[\\w.-]+\\/[\\w.-]+$/'],
    [JSON.stringify([entry({ change: 'a`b' })]), 'cases[0]: change must match /^[^`\\n]+$/'],
    [JSON.stringify([entry({ change: '' })]), 'cases[0]: change must match /^[^`\\n]+$/'],
    [JSON.stringify([entry({ base: 'a'.repeat(39) })]), 'cases[0]: base must match /^[0-9a-f]{40}$/'],
    [JSON.stringify([entry({ head: `${SHA_B}0` })]), 'cases[0]: head must match /^[0-9a-f]{40}$/'],
    [JSON.stringify([entry({ head: ` ${SHA_B.slice(1)}` })]), 'cases[0]: head must match /^[0-9a-f]{40}$/'],
    [JSON.stringify([entry({ commits: 0 })]), 'cases[0]: commits must be a positive integer'],
    [JSON.stringify([entry({ commits: 1.5 })]), 'cases[0]: commits must be a positive integer'],
    [JSON.stringify([entry({ commits: '1' })]), 'cases[0]: commits must be a positive integer'],
    [JSON.stringify([entry({ install: 1 })]), 'cases[0]: install must be a string'],
    [JSON.stringify([entry({ rounds: 'default' })]), 'cases[0]: rounds must list default or low'],
    [JSON.stringify([entry({ rounds: ['high'] })]), 'cases[0]: rounds must list default or low'],
    [JSON.stringify([entry(), entry({ key: 'x2' }), entry({ key: 'x2' })]), 'cases: duplicate key x2'],
  ])('rejects %s', (json, message) => {
    assert.throws(() => parseCases(json), { message });
  });

  it('accepts commits of 1 and an empty round list', () => {
    assert.equal(parseCases(JSON.stringify([entry({ commits: 1, rounds: [] })]))[0]?.commits, 1);
  });
});

describe('planRuns', () => {
  it('crosses each case in the round with every arm, model and run number', () => {
    const runs = planRuns([aCase(), aCase({ key: 'x2', rounds: ['low'] })], 'default', ROUNDS);

    assert.deepEqual(
      runs.map((run) => run.id),
      [
        'x1/thermos/opus/run-1',
        'x1/thermos/opus/run-2',
        'x1/thermos/sonnet/run-1',
        'x1/thermos/sonnet/run-2',
        'x1/thermos-claude/opus/run-1',
        'x1/thermos-claude/opus/run-2',
        'x1/thermos-claude/sonnet/run-1',
        'x1/thermos-claude/sonnet/run-2',
      ],
    );
    assert.deepEqual(
      runs.map((run) => [run.arm.name, run.model, run.k, run.effort, run.case.key]),
      runs.map((run) => {
        const [key, arm, model, k] = run.id.split('/');

        return [arm, model, Number(k?.slice(4)), null, key];
      }),
    );
  });

  it('runs the low round three times per cell at low effort', () => {
    const runs = planRuns([aCase(), aCase({ key: 'x2', rounds: ['default'] })], 'low', ROUNDS);

    assert.equal(runs.length, 12);
    assert.ok(runs.every((run) => run.effort === 'low' && run.id.startsWith('x1/')));
    assert.deepEqual(
      runs.filter((run) => run.id.startsWith('x1/thermos/opus/')).map((run) => run.id),
      ['x1/thermos/opus/run-1', 'x1/thermos/opus/run-2', 'x1/thermos/opus/run-3'],
    );
  });
});

describe('prompt', () => {
  it('names the change, the diff command and the model, with no effort in the default round', () => {
    const [run] = planRuns([aCase()], 'default', ROUNDS);

    assert.ok(run);
    assert.equal(
      prompt(run),
      `/thermos:thermos PR #7 of org/repo (base aaaaaaaaaa, head bbbbbbbbbb), checked out here as HEAD; diff it with \`git diff ${SHA_A}..HEAD\`. --model opus\n`,
    );
  });

  it('passes the effort in the low round and the arm command', () => {
    const run = planRuns([aCase()], 'low', ROUNDS).find((candidate) => candidate.arm === ARMS[1] && candidate.model === 'sonnet');

    assert.ok(run);
    assert.equal(prompt(run), `/thermos-experimental:thermos-claude ${scope(aCase())} --model sonnet --effort low\n`);
  });
});

describe('change', () => {
  it('names the change, its repository, base and head, without the checkout or diff instructions', () => {
    assert.equal(change(aCase()), 'PR #7 of org/repo (base aaaaaaaaaa, head bbbbbbbbbb)');
  });
});

describe('isLimitStop', () => {
  muirTestEach([
    ["You've hit your session limit · resets 3pm", true],
    ['  You’ve hit your weekly limit\n', true],
    ['Review done. You have hit your limit', false],
    ["The finding quotes \"You've hit your session limit\" from the CLI.", false],
    ["You've hit your stride", false],
    ['', false],
  ])('%j -> %j', (result, expected) => {
    assert.equal(isLimitStop(result), expected);
  });
});
