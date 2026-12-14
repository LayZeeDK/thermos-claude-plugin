import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { muirTestFor } from '@muirjs/madrox-node-test';

import { armShas, blind, labelsPath, liveContext, main, readSession, runAll, runDir, score, setAside, status, writeReports, type Context } from './eval.ts';
import { changes, git, resetCheckout } from './git-work.ts';
import { parseCases, planRuns, type Case } from './matrix.ts';

// The fixtures run git without the user's global config, whose hooks start a shell on every commit and checkout.
const gitConfig = join(mkdtempSync(join(tmpdir(), 'evals-gitconfig-')), 'config');
writeFileSync(gitConfig, '');
process.env['GIT_CONFIG_GLOBAL'] = gitConfig;
process.env['GIT_CONFIG_NOSYSTEM'] = '1';
const script = join(import.meta.dirname, 'eval.ts');

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

interface Reply {
  readonly result?: string;
  readonly isError?: boolean;
  readonly status?: number;
  readonly write?: string;
  readonly raw?: string;
}

/**
 * A context whose git work is in memory (git-work.test.ts covers the real one) and whose run-slim is a fake that writes
 * the session file run-slim would write. A staged arm is a folder holding `arm.txt`, naming its folder and commit.
 */
function setup(t: TestContext, replies: (call: number) => Reply = () => ({})) {
  const tmp = mkdtempSync(join(tmpdir(), 'evals-run-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  const base = BASE;
  const head = HEAD;
  const refs = new Map([
    ['main', '1'.repeat(40)],
    ['HEAD', '2'.repeat(40)],
  ]);
  const dirty = new Map<string, string>();
  const cases: Case[] = [
    { key: 'c1', repo: 'org/app', change: 'PR #1', base, head, commits: 1, rounds: ['default', 'low'] },
    { key: 'c2', repo: 'LayZeeDK/thermos-claude-plugin', change: 'PR #2', base, head, commits: 1, rounds: ['default'] },
  ];
  const calls: string[][] = [];
  const lines: string[] = [];
  const prepared: string[] = [];
  const ctx: Context = {
    root: join(tmp, 'evals'),
    repoRoot: repo,
    cases,
    // Two runs per cell in the default round and one in the low round keep the fixtures small.
    rounds: { default: { effort: null, runsPerCell: 2 }, low: { effort: 'low', runsPerCell: 1 } },
    projectsRoot: join(tmp, 'projects'),
    runSlim: async (args) => {
      calls.push([...args]);
      const value = (flag: string): string => args[args.indexOf(flag) + 1] ?? '';
      const reply = replies(calls.length);

      if (reply.write !== undefined) {
        dirty.set(value('--cwd'), `?? ${reply.write}`);
      }

      const stdout =
        reply.raw ?? JSON.stringify({ result: reply.result ?? 'review', is_error: reply.isError ?? false, total_cost_usd: 1.5, session_id: `s${calls.length}` });
      writeFileSync(value('--out'), JSON.stringify({ status: reply.status ?? 0, ms: 9, stdout }));

      return reply.status ?? 0;
    },
    resolveRef: (ref) => refs.get(ref) ?? '',
    stage: (sha, dir, dest) => {
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, 'arm.txt'), `${dir}@${sha}`);
    },
    prepare: (entry, dest) => {
      prepared.push(`${entry.key} ${dest}`);
      mkdirSync(dest, { recursive: true });
    },
    changes: (checkout) => dirty.get(checkout) ?? '',
    reset: (checkout) => dirty.delete(checkout),
    record: (checkout, base) => ({ diff: `diff of ${checkout} from ${base}\n`, log: `log of ${checkout} from ${base}\n` }),
    log: (line) => lines.push(line),
  };

  return { ctx, calls, lines, prepared, repo, base, head, refs, dirty };
}

function result(ctx: Context, id: string, round: 'default' | 'low' = 'default'): Record<string, unknown> {
  const run = planRuns(ctx.cases, round, ctx.rounds).find((candidate) => candidate.id === id);
  assert.ok(run);

  return JSON.parse(readFileSync(join(runDir(ctx, round, run), 'result.json'), 'utf8'));
}

describe('runAll', { concurrency: true }, () => {
  it('runs every review once, staging each arm at its commit, and skips finished runs', async (t) => {
    const { ctx, calls, prepared } = setup(t);

    assert.deepEqual(await runAll(ctx, 'default', /^c1\//, 2), Array(8).fill('ran'));

    assert.equal(calls.length, 8);
    assert.deepEqual(new Set(prepared), new Set([`c1 ${join(ctx.root, 'repos', 'c1')}`]));
    assert.equal(status(ctx, 'default', /^c1\/thermos\/opus\/run-1$/)[0], 'done    c1/thermos/opus/run-1');
    const first = calls[0] ?? [];
    const plugin = first[first.indexOf('--plugin-dir') + 1] ?? '';
    assert.equal(plugin, join(ctx.root, 'arms', `thermos-${'1'.repeat(12)}`));
    assert.equal(readFileSync(join(plugin, 'arm.txt'), 'utf8'), `plugins/thermos@${'1'.repeat(40)}`);
    assert.deepEqual(first.slice(first.indexOf('--offline')), [
      '--offline',
      '--allow',
      'Agent Skill',
      '--deny',
      'AskUserQuestion Bash(npx stryker:*) Bash(stryker:*) Bash(npm run mutate:*) Bash(pnpm stryker:*) Bash(yarn stryker:*)',
      '--timeout-min',
      '30',
    ]);
    assert.equal(first[first.indexOf('--cwd') + 1], join(ctx.root, 'repos', 'c1'));
    assert.equal(readFileSync(first[first.indexOf('--prompt-file') + 1] ?? '', 'utf8').startsWith('/thermos:thermos PR #1 of org/app'), true);
    const experimental = calls.find((args) => readFileSync(args[args.indexOf('--prompt-file') + 1] ?? '', 'utf8').startsWith('/thermos-experimental'));
    assert.ok(experimental);
    assert.equal(readFileSync(join(experimental[experimental.indexOf('--plugin-dir') + 1] ?? '', 'arm.txt'), 'utf8'), `plugins/thermos-experimental@${'2'.repeat(40)}`);
    assert.deepEqual(result(ctx, 'c1/thermos-claude/sonnet/run-2'), {
      id: 'c1/thermos-claude/sonnet/run-2',
      model: 'sonnet',
      effort: null,
      failed: false,
      checkoutChanges: '',
      result: 'review',
      isError: false,
      costUsd: 1.5,
      sessionId: result(ctx, 'c1/thermos-claude/sonnet/run-2')['sessionId'],
      ms: 9,
      status: 0,
    });
    assert.deepEqual(JSON.parse(readFileSync(join(ctx.root, 'default', 'set.json'), 'utf8')), { arms: { thermos: '1'.repeat(40), 'thermos-claude': '2'.repeat(40) } });

    assert.deepEqual(await runAll(ctx, 'default', /^c1\//, 1), Array(8).fill('done'));
    assert.equal(calls.length, 8);
  });

  it('stops starting runs after a usage-limit stop and keeps that session aside', async (t) => {
    const { ctx, calls, lines, dirty } = setup(t, (call) =>
      call <= 2 ? { result: "You've hit your session limit", isError: true, status: 1, write: 'half.txt' } : {},
    );

    assert.deepEqual(await runAll(ctx, 'default', /./, 1), ['limit']);
    assert.deepEqual(await runAll(ctx, 'default', /./, 1), ['limit']);

    assert.equal(calls.length, 2);
    const dir = join(ctx.root, 'default', 'c1', 'thermos', 'opus', 'run-1');
    assert.deepEqual(readdirSync(dir).sort(), ['prompt.md', 'session-limit-1.json', 'session-limit-2.json']);
    assert.deepEqual(lines, ['limit c1/thermos/opus/run-1', 'limit c1/thermos/opus/run-1']);
    assert.equal(status(ctx, 'default', /run-1$/)[0], 'limit   c1/thermos/opus/run-1');
    assert.equal(dirty.size, 0);
  });

  it('lets other workers finish their current run but start no new one after a limit', async (t) => {
    const { ctx, calls } = setup(t, (call) => (call === 1 ? { result: "You've hit your weekly limit" } : {}));

    const outcomes = await runAll(ctx, 'default', /./, 2);

    assert.deepEqual(outcomes.toSorted(), ['limit', 'ran']);
    assert.equal(calls.length, 2);
  });

  it('records a failed session, its changes to the checkout, and cleans the checkout', async (t) => {
    const { ctx, dirty, lines } = setup(t, (call) => (call === 1 ? { isError: true, status: 1, write: 'note.txt' } : { raw: '{}' }));

    assert.deepEqual(await runAll(ctx, 'low', /thermos\/opus/, 1), ['failed']);
    assert.deepEqual(await runAll(ctx, 'low', /thermos-claude\/opus/, 1), ['failed']);

    assert.deepEqual(lines, ['failed c1/thermos/opus/run-1 $1.5', 'failed c1/thermos-claude/opus/run-1 $?']);
    assert.equal(result(ctx, 'c1/thermos/opus/run-1', 'low')['checkoutChanges'], '?? note.txt');
    assert.equal(result(ctx, 'c1/thermos/opus/run-1', 'low')['effort'], 'low');
    assert.equal(dirty.size, 0);
    assert.equal(status(ctx, 'low', /thermos\/opus/)[0], 'failed  c1/thermos/opus/run-1');
  });

  muirTestFor([
    [{ status: 1 }, true],
    [{ isError: true }, true],
    [{}, false],
  ] as const)('marks %j failed or not', async ([reply, failed], t) => {
    const { ctx } = setup(t, () => reply);

    await runAll(ctx, 'low', /thermos\/opus/, 1);

    assert.equal(result(ctx, 'c1/thermos/opus/run-1', 'low')['failed'], failed);
  });

  it('lets the other worker finish its paid run, then starts no new one and throws, when a worker throws', async (t) => {
    const { ctx, calls, dirty } = setup(t);
    dirty.set(join(ctx.root, 'repos', 'c2'), '?? stray.txt');

    await assert.rejects(runAll(ctx, 'default', /run-1$/, 2), { message: /repos.c2 has changes before c2\/thermos\/opus\/run-1/ });

    assert.equal(calls.length, 1);
    assert.equal(result(ctx, 'c1/thermos/opus/run-1')['failed'], false);
  });

  it('refuses a checkout with changes before a run', async (t) => {
    const { ctx, dirty } = setup(t);
    await runAll(ctx, 'low', /thermos\/opus/, 1);
    dirty.set(join(ctx.root, 'repos', 'c1'), '?? stray.txt');

    await assert.rejects(runAll(ctx, 'low', /thermos\/sonnet/, 1), {
      message: `${join(ctx.root, 'repos', 'c1')} has changes before c1/thermos/sonnet/run-1:\n?? stray.txt`,
    });
  });
});

describe('armShas', { concurrency: true }, () => {
  it('keeps the commits recorded at the round start', (t) => {
    const { ctx, refs } = setup(t);
    armShas(ctx, 'default');
    refs.set('HEAD', '3'.repeat(40));

    assert.deepEqual([...armShas(ctx, 'default')], [
      ['thermos', '1'.repeat(40)],
      ['thermos-claude', '2'.repeat(40)],
    ]);
  });

  muirTestFor([{ arms: { thermos: 'a' } }, { arms: [] }, []])('refuses set.json %j', (set, t) => {
    const { ctx } = setup(t);
    mkdirSync(join(ctx.root, 'default'), { recursive: true });
    writeFileSync(join(ctx.root, 'default', 'set.json'), JSON.stringify(set));

    assert.throws(() => armShas(ctx, 'default'), { message: /no commit for arm thermos/ });
  });
});

describe('readSession', () => {
  it('reads an error with no result from a missing or unparsable session', (t) => {
    const { ctx } = setup(t);
    mkdirSync(ctx.root, { recursive: true });
    const path = join(ctx.root, 's.json');
    const empty = { result: '', isError: true, costUsd: null, sessionId: null, ms: null, status: null };

    assert.deepEqual(readSession(path), empty);
    writeFileSync(path, JSON.stringify({ stdout: 'not json' }));
    assert.deepEqual(readSession(path), empty);
    writeFileSync(path, JSON.stringify({ stdout: '[1]', ms: 'x', status: 'y' }));
    assert.deepEqual(readSession(path), empty);
    writeFileSync(path, JSON.stringify({ stdout: 7 }));
    assert.deepEqual(readSession(path), empty);
    writeFileSync(path, '[]');
    assert.deepEqual(readSession(path), empty);
    writeFileSync(path, 'null');
    assert.deepEqual(readSession(path), empty);
    writeFileSync(path, JSON.stringify({ stdout: JSON.stringify({ result: 3, is_error: 'no', total_cost_usd: '1', session_id: 4 }) }));
    assert.deepEqual(readSession(path), empty);
  });
});

describe('setAside', () => {
  it('moves a failed run’s files into a new aside folder each time, so the run runs again', async (t) => {
    const { ctx, calls } = setup(t, () => ({ status: 1 }));
    await runAll(ctx, 'low', /thermos\/opus/, 1);

    assert.deepEqual(setAside(ctx, 'low', /c1\/thermos\//), ['c1/thermos/opus/run-1']);
    await runAll(ctx, 'low', /thermos\/opus/, 1);
    setAside(ctx, 'low', /thermos\/opus/);

    const dir = join(ctx.root, 'low', 'c1', 'thermos', 'opus', 'run-1');
    assert.deepEqual(readdirSync(dir).sort(), ['aside-1', 'aside-2']);
    assert.deepEqual(readdirSync(join(dir, 'aside-2')).sort(), ['prompt.md', 'result.json', 'session.json']);
    assert.equal(calls.length, 2);
  });

  it('keeps finished, limit-stopped and unstarted runs', async (t) => {
    const { ctx } = setup(t, (call) => (call === 2 ? { result: "You've hit your session limit" } : {}));
    await runAll(ctx, 'low', /c1\/thermos\/opus/, 1);
    await runAll(ctx, 'low', /c1\/thermos\/sonnet/, 1);

    assert.deepEqual(setAside(ctx, 'low', /./), []);
    assert.deepEqual(status(ctx, 'low', /c1\/thermos\//), ['done    c1/thermos/opus/run-1', 'limit   c1/thermos/sonnet/run-1']);
  });

  it('refuses, before moving any, failed runs a judged case labels, and moves the unlabelled ones', async (t) => {
    const { ctx } = setup(t, () => ({ status: 1 }));
    await runAll(ctx, 'low', /^c1\//, 1);
    const judgeDir = join(ctx.root, 'low', 'judge', 'c1');
    mkdirSync(judgeDir, { recursive: true });
    mkdirSync(join(ctx.root, 'low', 'labels'), { recursive: true });
    writeFileSync(labelsPath(ctx, 'low', 'c1'), JSON.stringify({ R01: 'c1/thermos/opus/run-1', R02: 'c1/thermos-claude/opus/run-1' }));

    assert.deepEqual(setAside(ctx, 'low', /c1\/thermos\/opus/), ['c1/thermos/opus/run-1']);
    await runAll(ctx, 'low', /c1\/thermos\/opus/, 1);
    writeFileSync(join(judgeDir, 'verdicts.json'), '{}');
    assert.throws(() => setAside(ctx, 'low', /c1\/thermos\/opus/), { message: 'judged, so not set aside: c1/thermos/opus/run-1' });
    assert.throws(() => setAside(ctx, 'low', /./), { message: 'judged, so not set aside: c1/thermos/opus/run-1, c1/thermos-claude/opus/run-1' });
    assert.deepEqual(status(ctx, 'low', /thermos-claude\/sonnet/), ['failed  c1/thermos-claude/sonnet/run-1']);
    assert.deepEqual(setAside(ctx, 'low', /sonnet/), ['c1/thermos/sonnet/run-1', 'c1/thermos-claude/sonnet/run-1']);
  });
});

function writeSubagents(ctx: Context, sessionId: string, reports: readonly string[]): void {
  const dir = join(ctx.projectsRoot, 'p', sessionId, 'subagents');
  mkdirSync(dir, { recursive: true });
  reports.forEach((report, index) => {
    writeFileSync(join(dir, `agent-${index}.meta.json`), JSON.stringify({ agentType: 'thermos:thermo-nuclear-reviewer' }));
    writeFileSync(join(dir, `agent-${index}.jsonl`), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: report }] } }));
  });
}

describe('writeReports', { concurrency: true }, () => {
  it('writes the reports and synthesis of finished runs and names runs whose reports are missing or short', async (t) => {
    const { ctx } = setup(t, (call) => (call === 3 ? { raw: '{}' } : {}));
    await runAll(ctx, 'low', /./, 1);
    writeSubagents(ctx, 's1', ['x'.repeat(200), 'thermos:thermo-nuclear-reviewer says '.padEnd(200, 'y')]);
    writeSubagents(ctx, 's2', ['x'.repeat(199), 'y'.repeat(300)]);
    mkdirSync(ctx.projectsRoot, { recursive: true });

    assert.deepEqual(writeReports(ctx, 'low'), [
      'c1/thermos/sonnet/run-1: 2 reviewers, 1 without a report',
      'c1/thermos-claude/opus/run-1: 0 reviewers, 0 without a report',
      'c1/thermos-claude/sonnet/run-1: 0 reviewers, 0 without a report',
    ]);
    const dir = join(ctx.root, 'low', 'c1', 'thermos', 'opus', 'run-1');
    assert.equal(readFileSync(join(dir, 'reports.md'), 'utf8'), `## Reviewer report\n\n${'x'.repeat(200)}\n\n---\n\n## Reviewer report\n\nthermos:thermo-nuclear-reviewer says ${'y'.repeat(163)}`);
    assert.equal(readFileSync(join(dir, 'synthesis.md'), 'utf8'), 'review');
    assert.equal(existsSync(join(ctx.root, 'low', 'c2')), false);
  });

  it('writes "(no report)" for a reviewer that left none', async (t) => {
    const { ctx } = setup(t);
    await runAll(ctx, 'low', /thermos\/opus/, 1);
    const dir = join(ctx.projectsRoot, 'p', 's1', 'subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'agent-0.meta.json'), JSON.stringify({ agentType: 'thermos:thermo-nuclear-reviewer' }));
    const unfinished = join(ctx.root, 'low', 'c1', 'thermos', 'sonnet', 'run-1');
    mkdirSync(unfinished, { recursive: true });
    writeFileSync(join(unfinished, 'prompt.md'), 'p');

    assert.deepEqual(writeReports(ctx, 'low'), ['c1/thermos/opus/run-1: 1 reviewers, 1 without a report']);
    assert.equal(readFileSync(join(ctx.root, 'low', 'c1', 'thermos', 'opus', 'run-1', 'reports.md'), 'utf8'), '## Reviewer report\n\n(no report)');
  });
});

describe('blind and score', { concurrency: true }, () => {
  async function judged(t: TestContext) {
    const env = setup(t);
    await runAll(env.ctx, 'default', /run-1$/, 2);
    mkdirSync(env.ctx.projectsRoot, { recursive: true });

    for (const run of planRuns(env.ctx.cases, 'default', env.ctx.rounds).filter((candidate) => candidate.k === 1)) {
      writeFileSync(join(runDir(env.ctx, 'default', run), 'reports.md'), `report of ${run.id} by thermos-claude`);
    }

    return env;
  }

  it('labels each case’s reports, scrubs arm names outside the plugin repository, and writes the brief', async (t) => {
    const { ctx, base, lines } = await judged(t);
    lines.length = 0;
    const known = join(ctx.root, 'known');
    mkdirSync(join(known, 'group', 'judge', 'c1'), { recursive: true });
    writeFileSync(join(known, 'group', 'judge', 'c1', 'verdicts.json'), '{}');

    assert.equal(await main(['blind', 'default', '--known', known], ctx), 0);

    const judge = join(ctx.root, 'default', 'judge');
    assert.deepEqual(lines, [join(judge, 'c1', 'brief.md'), join(judge, 'c2', 'brief.md')]);
    assert.equal(labelsPath(ctx, 'default', 'c1'), join(ctx.root, 'default', 'labels', 'c1.json'));
    const mapping = (key: string): Record<string, string> => JSON.parse(readFileSync(labelsPath(ctx, 'default', key), 'utf8'));
    assert.deepEqual(Object.values(mapping('c1')).sort(), planRuns([ctx.cases[0]!], 'default', ctx.rounds).filter((run) => run.k === 1).map((run) => run.id).sort());
    assert.deepEqual(readdirSync(join(judge, 'c1')).sort(), ['R01.md', 'R02.md', 'R03.md', 'R04.md', 'allowed.txt', 'brief.md', 'diff.patch', 'log.txt']);
    assert.deepEqual(
      [readFileSync(join(judge, 'c1', 'allowed.txt'), 'utf8'), readFileSync(join(judge, 'c2', 'allowed.txt'), 'utf8')],
      [
        `${join(judge, 'c1')}\n${join(ctx.root, 'repos', 'c1')}\n${join(known, 'group', 'judge', 'c1', 'verdicts.json')}\n`,
        `${join(judge, 'c2')}\n${join(ctx.root, 'repos', 'c2')}\n`,
      ],
    );
    assert.equal(readFileSync(join(judge, 'c1', 'diff.patch'), 'utf8'), `diff of ${join(ctx.root, 'repos', 'c1')} from ${base}\n`);
    assert.equal(readFileSync(join(judge, 'c1', 'log.txt'), 'utf8'), `log of ${join(ctx.root, 'repos', 'c1')} from ${base}\n`);
    assert.equal(readFileSync(join(judge, 'c1', 'R01.md'), 'utf8'), `report of ${mapping('c1')['R01']} by the review`.replace(/thermos-claude|thermos/g, 'the review'));
    assert.equal(readFileSync(join(judge, 'c2', 'R01.md'), 'utf8'), `report of ${mapping('c2')['R01']} by thermos-claude`);
    const brief = readFileSync(join(judge, 'c1', 'brief.md'), 'utf8');
    assert.equal(brief.includes('{{'), false);
    assert.equal(brief.includes(`Input directory: \`${join(judge, 'c1')}\``), true);
    assert.equal(brief.includes(`The change: PR #1 of org/app (base ${base.slice(0, 10)}`), true);
    // A Windows checkout with core.autocrlf gives the template CRLF line endings.
    assert.match(brief, /head b{10}\)\.\r?\n/);
    assert.equal(brief.includes(`Your output file: \`${join(judge, 'c1', 'verdicts.json')}\``), true);
    assert.equal(brief.includes(`checkout of the change's head: \`${join(ctx.root, 'repos', 'c1')}\``), true);
    assert.equal(brief.includes(`"diff": "c1"`), true);
    assert.equal(brief.includes(`other review runs: \`${join(known, 'group', 'judge', 'c1', 'verdicts.json')}\``), true);
    assert.equal(readFileSync(join(judge, 'c2', 'brief.md'), 'utf8').includes('other review runs: none.'), true);
  });

  it('finds no prior verdicts when the known folder is missing, and skips cases without reports', async (t) => {
    const { ctx } = await judged(t);
    rmSync(join(ctx.root, 'default', 'c2'), { recursive: true });
    const unreported = join(ctx.root, 'default', 'c1', 'thermos', 'opus', 'run-2');
    mkdirSync(unreported, { recursive: true });
    writeFileSync(join(unreported, 'prompt.md'), 'p');

    assert.deepEqual(blind(ctx, 'default', join(ctx.root, 'missing')), [join(ctx.root, 'default', 'judge', 'c1', 'brief.md')]);

    assert.deepEqual(readdirSync(join(ctx.root, 'default', 'judge')), ['c1']);
    assert.deepEqual(readdirSync(join(ctx.root, 'default', 'judge', 'c1')).length, 8);
    assert.equal(readFileSync(join(ctx.root, 'default', 'judge', 'c1', 'brief.md'), 'utf8').includes('other review runs: none.'), true);
  });

  it('scores the judged cases per run and per arm and model', async (t) => {
    const { ctx, lines } = await judged(t);
    blind(ctx, 'default', join(ctx.root, 'missing'));
    const mapping: Record<string, string> = JSON.parse(readFileSync(labelsPath(ctx, 'default', 'c1'), 'utf8'));
    const label = (id: string): string => Object.keys(mapping).find((key) => mapping[key] === id) ?? '';
    const none = { findings: 0, issues: [], claimed: {} };
    writeFileSync(
      join(ctx.root, 'default', 'judge', 'c1', 'verdicts.json'),
      JSON.stringify({
        issues: [{ id: 'N01', verdict: 'CONFIRMED', severity: 'medium' }],
        runs: {
          [label('c1/thermos/opus/run-1')]: { findings: 1, issues: ['N01'], claimed: { N01: 'high' } },
          [label('c1/thermos-claude/opus/run-1')]: none,
          [label('c1/thermos/sonnet/run-1')]: none,
          [label('c1/thermos-claude/sonnet/run-1')]: none,
        },
      }),
    );
    lines.length = 0;

    assert.equal(await main(['score', 'default'], ctx), 0);

    assert.deepEqual(lines, [
      'thermos-claude/opus runs=1 medium+=0/1 wRecall=0% wPrecision=-',
      'thermos-claude/sonnet runs=1 medium+=0/1 wRecall=0% wPrecision=-',
      'thermos/opus runs=1 medium+=1/1 wRecall=100% wPrecision=100%',
      'thermos/sonnet runs=1 medium+=0/1 wRecall=0% wPrecision=-',
    ]);
    const { rows } = score(ctx, 'default');
    assert.deepEqual(
      rows.map((row) => row.id),
      ['c1/thermos/opus/run-1', 'c1/thermos-claude/opus/run-1', 'c1/thermos/sonnet/run-1', 'c1/thermos-claude/sonnet/run-1'],
    );
    assert.equal(JSON.parse(readFileSync(join(ctx.root, 'default', 'scores.json'), 'utf8')).pooled.length, 4);
  });

  muirTestFor(['[]', '{}', JSON.stringify({ R01: 'c1/thermos/opus/run-1', R02: 3 })])('refuses the mapping %s', async (mapping, t) => {
    const { ctx } = await judged(t);
    const judgeDir = join(ctx.root, 'default', 'judge', 'c1');
    mkdirSync(judgeDir, { recursive: true });
    mkdirSync(join(ctx.root, 'default', 'labels'), { recursive: true });
    writeFileSync(labelsPath(ctx, 'default', 'c1'), mapping);
    writeFileSync(join(judgeDir, 'verdicts.json'), JSON.stringify({ issues: [], runs: { R01: { findings: 0, issues: [], claimed: {} } } }));

    assert.throws(() => score(ctx, 'default'), { message: `${labelsPath(ctx, 'default', 'c1')}: expected labels mapped to run ids` });
  });

  it('refuses a mapping whose labels blind would not give its runs', async (t) => {
    const { ctx } = await judged(t);
    blind(ctx, 'default', join(ctx.root, 'missing'));
    const judgeDir = join(ctx.root, 'default', 'judge', 'c1');
    const labelsFile = labelsPath(ctx, 'default', 'c1');
    const labels: Record<string, string> = JSON.parse(readFileSync(labelsFile, 'utf8'));
    const [first, second] = Object.keys(labels);
    assert.ok(first !== undefined && second !== undefined);
    writeFileSync(labelsFile, JSON.stringify({ ...labels, [first]: labels[second], [second]: labels[first] }));
    writeFileSync(join(judgeDir, 'verdicts.json'), '{}');

    assert.throws(() => score(ctx, 'default'), { message: `${labelsFile}: does not hold the labels blind gives these runs` });
  });

  it('keeps a judged case’s labels, and drops stale reports when blinding again', async (t) => {
    const { ctx } = await judged(t);
    const judgeDir = join(ctx.root, 'default', 'judge', 'c1');
    const missing = join(ctx.root, 'missing');
    blind(ctx, 'default', missing);
    writeFileSync(join(judgeDir, 'R09.md'), 'stale');
    for (const name of ['notes.md', 'R09.md.bak', 'xR09.md']) {
      writeFileSync(join(judgeDir, name), 'kept');
    }

    blind(ctx, 'default', missing);
    assert.deepEqual(readdirSync(judgeDir).sort(), [
      'R01.md',
      'R02.md',
      'R03.md',
      'R04.md',
      'R09.md.bak',
      'allowed.txt',
      'brief.md',
      'diff.patch',
      'log.txt',
      'notes.md',
      'xR09.md',
    ]);

    const mapping = readFileSync(labelsPath(ctx, 'default', 'c1'), 'utf8');
    writeFileSync(join(judgeDir, 'verdicts.json'), '{}');
    rmSync(join(judgeDir, 'R01.md'));
    const c2 = join(ctx.root, 'default', 'judge', 'c2', 'brief.md');

    assert.deepEqual(blind(ctx, 'default', missing), ['kept c1: already judged; not judged: none; reports gone: none', c2]);

    for (const model of ['opus', 'sonnet']) {
      const late = join(ctx.root, 'default', 'c1', 'thermos', model, 'run-2');
      mkdirSync(late, { recursive: true });
      writeFileSync(join(late, 'reports.md'), 'late');
      rmSync(join(ctx.root, 'default', 'c1', 'thermos', model, 'run-1', 'reports.md'));
    }

    const gone = Object.values<string>(JSON.parse(mapping)).filter((id) => id.startsWith('c1/thermos/'));
    assert.deepEqual(blind(ctx, 'default', missing), [
      `kept c1: already judged; not judged: c1/thermos/opus/run-2, c1/thermos/sonnet/run-2; reports gone: ${gone.join(', ')}`,
      c2,
    ]);
    assert.equal(gone.length, 2);
    assert.equal(readFileSync(labelsPath(ctx, 'default', 'c1'), 'utf8'), mapping);
    assert.equal(existsSync(join(judgeDir, 'R01.md')), false);
  });

  it('reports a judged case whose runs all lost their reports', async (t) => {
    const { ctx } = await judged(t);
    const missing = join(ctx.root, 'missing');
    blind(ctx, 'default', missing);
    writeFileSync(join(ctx.root, 'default', 'judge', 'c2', 'verdicts.json'), '{}');
    rmSync(join(ctx.root, 'default', 'c2'), { recursive: true });

    assert.equal(blind(ctx, 'default', missing)[1]?.startsWith('kept c2: already judged; not judged: none; reports gone: c2/'), true);
  });

  it('refuses to score a case whose judged reports changed after blinding', async (t) => {
    const { ctx } = await judged(t);
    blind(ctx, 'default', join(ctx.root, 'missing'));
    const judgeDir = join(ctx.root, 'default', 'judge', 'c2');
    const mapping: Record<string, string> = JSON.parse(readFileSync(labelsPath(ctx, 'default', 'c2'), 'utf8'));
    const none = { findings: 0, issues: [], claimed: {} };
    writeFileSync(join(judgeDir, 'verdicts.json'), JSON.stringify({ issues: [], runs: Object.fromEntries(Object.keys(mapping).map((label) => [label, none])) }));
    assert.equal(score(ctx, 'default').rows.length, 4);
    const rewritten = mapping['R02'] ?? '';
    const removed = mapping['R03'] ?? '';
    writeFileSync(join(runDir(ctx, 'default', { id: rewritten }), 'reports.md'), 'a rerun');

    assert.throws(() => score(ctx, 'default'), { message: `${judgeDir}: reports changed after judging: R02 (${rewritten})` });
    rmSync(join(runDir(ctx, 'default', { id: removed }), 'reports.md'));

    assert.throws(() => score(ctx, 'default'), {
      message: `${judgeDir}: reports changed after judging: R02 (${rewritten}), R03 (${removed})`,
    });
  });
});

describe('main', { concurrency: true }, () => {
  muirTestFor([['run'], ['run', 'high'], ['run', 'default', '--concurrency', '0'], ['run', 'default', '--concurrency', '1.5']])(
    'prints the usage for %j',
    async (argv, t) => {
    const { ctx, lines } = setup(t);

    assert.equal(await main(argv, ctx), 2);
    assert.deepEqual(lines, ['usage: eval.ts <prepare|status|run|rerun|reports|blind|score> <default|low> [--only <regex>] [--concurrency <n>] [--known <dir>]']);
    },
  );

  it('refuses an unknown command', async (t) => {
    const { ctx, lines } = setup(t);

    assert.equal(await main(['go', 'low'], ctx), 2);
    assert.deepEqual(lines, ['unknown command go']);
  });

  it('prepares the checkouts of the round’s cases that match --only', async (t) => {
    const { ctx, lines } = setup(t);

    assert.equal(await main(['prepare', 'default', '--only', '^c'], ctx), 0);
    assert.equal(await main(['prepare', 'low', '--only', 'x'], ctx), 0);

    assert.deepEqual(lines, ['prepared c1', 'prepared c2']);
    assert.deepEqual(readdirSync(join(ctx.root, 'repos')), ['c1', 'c2']);
  });

  it('prints the status of the selected runs', async (t) => {
    const { ctx, lines } = setup(t);

    const started = join(ctx.root, 'low', 'c1', 'thermos', 'sonnet', 'run-1');
    mkdirSync(started, { recursive: true });
    writeFileSync(join(started, 'prompt.md'), 'p');

    assert.equal(await main(['status', 'low', '--only', 'sonnet'], ctx), 0);
    assert.deepEqual(lines, ['pending c1/thermos/sonnet/run-1', 'pending c1/thermos-claude/sonnet/run-1']);
    lines.length = 0;

    assert.equal(await main(['status', 'low'], ctx), 0);
    assert.deepEqual(lines, status(ctx, 'low', /./));
    assert.equal(lines.length, 4);
  });

  it('lists every run it sets aside', async (t) => {
    const { ctx, lines } = setup(t, () => ({ isError: true }));
    await main(['run', 'low', '--only', 'opus'], ctx);
    lines.length = 0;

    await main(['rerun', 'low', '--only', 'opus'], ctx);

    assert.equal(lines[0], 'set aside: c1/thermos/opus/run-1, c1/thermos-claude/opus/run-1');
  });

  it('runs with the given concurrency and exits 3 after a limit stop', async (t) => {
    const { ctx, calls } = setup(t, (call) => (call === 1 ? { result: "You've hit your limit" } : {}));

    assert.equal(await main(['run', 'low', '--only', 'opus', '--concurrency', '1'], ctx), 3);
    assert.equal(calls.length, 1);
    assert.equal(await main(['run', 'low', '--only', 'opus'], ctx), 0);
    assert.equal(calls.length, 3);
  });

  it('reruns the failed runs, resumes after a limit stop and never runs a finished run again', async (t) => {
    const replies: Reply[] = [{ status: 1 }, { result: "You've hit your limit" }];
    const { ctx, calls, lines } = setup(t, (call) => replies[call - 1] ?? {});
    await main(['run', 'low', '--only', 'thermos/opus'], ctx);
    lines.length = 0;

    assert.equal(await main(['rerun', 'low', '--only', 'thermos/opus'], ctx), 3);
    assert.equal(await main(['rerun', 'low', '--only', 'thermos/opus'], ctx), 0);
    assert.equal(await main(['rerun', 'low', '--only', 'thermos/opus'], ctx), 0);

    assert.deepEqual(lines, [
      'set aside: c1/thermos/opus/run-1',
      'limit c1/thermos/opus/run-1',
      'set aside: none',
      'ran c1/thermos/opus/run-1 $1.5',
      'set aside: none',
    ]);
    assert.equal(calls.length, 3);
  });

  it('exits 1 when a report is missing and 0 when all are there', async (t) => {
    const { ctx, lines } = setup(t);
    mkdirSync(ctx.projectsRoot, { recursive: true });
    await main(['run', 'low', '--only', 'c1/thermos/opus'], ctx);
    lines.length = 0;

    assert.equal(await main(['reports', 'low'], ctx), 1);
    assert.deepEqual(lines, ['c1/thermos/opus/run-1: 0 reviewers, 0 without a report']);
    writeSubagents(ctx, 's1', ['a'.repeat(200), 'b'.repeat(200)]);
    assert.equal(await main(['reports', 'low'], ctx), 0);
  });

  it('defaults the known verdicts to the repository’s plans/measurements', async (t) => {
    const { ctx, repo } = setup(t);
    await main(['run', 'low', '--only', 'thermos/opus'], ctx);
    writeFileSync(join(ctx.root, 'low', 'c1', 'thermos', 'opus', 'run-1', 'reports.md'), 'r');
    mkdirSync(join(repo, 'plans', 'measurements', 'g', 'judge', 'c1'), { recursive: true });
    writeFileSync(join(repo, 'plans', 'measurements', 'g', 'judge', 'c1', 'verdicts.json'), '{}');

    await main(['blind', 'low'], ctx);

    assert.equal(
      readFileSync(join(ctx.root, 'low', 'judge', 'c1', 'brief.md'), 'utf8').includes(join(repo, 'plans', 'measurements', 'g', 'judge', 'c1', 'verdicts.json')),
      true,
    );
  });
});

describe('liveContext', () => {
  function live(t: TestContext) {
    const tmp = mkdtempSync(join(tmpdir(), 'evals-live-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const fakeRunSlim = join(tmp, 'run-slim.ts');
    writeFileSync(fakeRunSlim, 'process.exitCode = process.argv.length + 2;\n');

    return { tmp, ctx: liveContext({ THERMOS_EVALS_ROOT: join(tmp, 'root') }, join(tmp, 'home'), fakeRunSlim) };
  }

  it('reads the root from THERMOS_EVALS_ROOT, else uses the C: default', (t) => {
    const { tmp, ctx } = live(t);

    assert.equal(ctx.root, join(tmp, 'root'));
    assert.equal(liveContext({}, tmp).root, 'C:/tmp/slim-claude-p/thermos-evals');
  });

  it('uses this repository, its cases and the home folder’s Claude Code projects', (t) => {
    const { tmp, ctx } = live(t);
    const repoRoot = join(import.meta.dirname, '..', '..');

    assert.equal(ctx.repoRoot, repoRoot);
    assert.deepEqual(ctx.cases, parseCases(readFileSync(join(import.meta.dirname, 'cases.json'), 'utf8')));
    assert.equal(ctx.projectsRoot, join(tmp, 'home', '.claude', 'projects'));
    assert.equal(ctx.resolveRef('HEAD'), git(repoRoot, ['rev-parse', 'HEAD']));
    assert.equal(ctx.changes, changes);
    assert.equal(ctx.reset, resetCheckout);
  });

  it('passes the arguments to run-slim and resolves with its exit code', async (t) => {
    const { ctx } = live(t);

    assert.equal(await ctx.runSlim(['a', 'b', 'c']), 7);
  });

  it('runs the home folder’s run-slim with the console inherited and no window, and waits for its close', async () => {
    const home = join(tmpdir(), 'evals-home');
    const calls: unknown[] = [];
    const ctx = liveContext({}, home, undefined, (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      setImmediate(() => {
        child.emit('exit', 9);
        child.emit('close', 4);
      });

      return child;
    });

    assert.equal(await ctx.runSlim(['a']), 4);
    assert.deepEqual(calls, [
      {
        command: process.execPath,
        args: [join(home, '.claude', 'references', 'slim-claude-p', 'run-slim.ts'), 'a'],
        options: { stdio: 'inherit', windowsHide: true },
      },
    ]);
  });

  it('stages an arm from this repository', (t) => {
    const { tmp, ctx } = live(t);
    const dest = join(tmp, 'arm');

    ctx.stage(ctx.resolveRef('HEAD'), 'plugins/thermos', dest);

    assert.equal(existsSync(join(dest, '.claude-plugin', 'plugin.json')), true);
  });

  it('prepares a checkout, refusing one at another commit', (t) => {
    const { tmp, ctx } = live(t);
    const dest = join(tmp, 'checkout');
    mkdirSync(dest);
    git(dest, ['init', '--quiet']);
    git(dest, ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--quiet', '--allow-empty', '-m', 'x']);
    const entry = ctx.cases[0];
    assert.ok(entry);

    assert.throws(() => ctx.prepare(entry, dest), { message: `${dest} is at ${git(dest, ['rev-parse', 'HEAD'])}, not ${entry.head}` });
  });

  it('logs to the console', (t) => {
    const { ctx } = live(t);
    const log = t.mock.method(console, 'log', () => undefined);

    ctx.log('line');

    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [['line']]);
  });
});

describe('command line', () => {
  function runNode(args: readonly string[], root: string) {
    return spawnSync(process.execPath, args, {
      cwd: tmpdir(),
      encoding: 'utf8',
      env: { ...process.env, THERMOS_EVALS_ROOT: root },
      windowsHide: true,
    });
  }

  it('runs a command and exits with its code', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'evals-cli-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const statusRun = runNode([script, 'status', 'low', '--only', '^nx35143/thermos/opus/'], root);
    const usage = runNode([script], root);

    assert.deepEqual(
      [statusRun.status, statusRun.stdout],
      [0, 'pending nx35143/thermos/opus/run-1\npending nx35143/thermos/opus/run-2\npending nx35143/thermos/opus/run-3\n'],
    );
    assert.equal(usage.status, 2);
  });

  it('does nothing when imported, also from code with no script path', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'evals-cli-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const importer = join(root, 'importer.ts');
    const code = `await import(${JSON.stringify(pathToFileURL(script).href)});`;
    writeFileSync(importer, `${code}\n`);

    const fromScript = runNode([importer, 'status', 'low'], root);
    const fromCode = runNode(['--input-type=module', '-e', code], root);

    assert.deepEqual([fromScript.status, fromScript.stdout, fromCode.status, fromCode.stdout], [0, '', 0, '']);
  });
});
