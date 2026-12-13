// Runs /thermos and /thermos-experimental:thermos-claude over the judged diffs in slim `claude -p` sessions, then
// blinds the reviewer reports for a judge and scores the verdicts.
//
//   node tools/evals/eval.ts <prepare|status|run|rerun|reports|blind|score> <default|low> [--only <regex>] [--concurrency <n>]
//
// `prepare` fetches each case's checkout and installs its dependencies, so the reviews do not pay for it.
//
// A run is done when its result.json exists. `run` skips done runs and starts no new run after a usage-limit stop;
// `rerun` sets the matching failed runs' files aside and runs them again; a finished run is never paid for twice. To
// redo a finished run that `reports` flags, move its result.json aside by hand, then `run`; if its case is judged, move
// the case's verdicts.json aside first, since the new report needs a new judge. Once a case is judged,
// `rerun` refuses its labelled runs, `blind` keeps its labels and names the runs its judge has not seen or whose reports
// are gone, and `score` refuses it if a judged report changed. To judge such a case again, move its verdicts.json aside.
//
// `blind` prints one brief path per case. Start one judge per brief with the Agent tool, `subagent_type: "eval-judge"`
// (.claude/agents/eval-judge.md, which grants no shell), and the prompt "Follow the brief at <path>." Its hook binds
// each judge to the case of the first brief it reads, so start each judge on its own brief.
import { spawn, type SpawnOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { changeRecord, changes, git, githubRemote, prepareCheckout, resetCheckout, stageArm } from './git-work.ts';
import { labelRuns, parseVerdicts, pool, scoreDiff, scrub, type Pooled, type Row } from './judging.ts';
import {
  ARMS,
  ROUND_NAMES,
  ROUNDS,
  change,
  isLimitStop,
  parseCases,
  planRuns,
  prompt,
  type Arm,
  type Case,
  type Round,
  type Rounds,
  type Run,
} from './matrix.ts';
import { findSubagentsDir, reviewerReports } from './transcript.ts';

export interface Context {
  /** Everything the harness writes: arms, checkouts and one folder per round. Outside the home folder (slim-claude-p.md). */
  readonly root: string;
  /** This repository, whose refs the arms are staged from. */
  readonly repoRoot: string;
  readonly cases: readonly Case[];
  readonly rounds: Rounds;
  readonly projectsRoot: string;
  /** Runs `run-slim.ts` with these arguments and resolves to its exit status. */
  readonly runSlim: (args: readonly string[]) => Promise<number | null>;
  /** The git work, from git-work.ts in a real run. */
  readonly resolveRef: (ref: string) => string;
  readonly stage: (sha: string, dir: string, dest: string) => void;
  readonly prepare: (entry: Case, dest: string) => void;
  readonly changes: (checkout: string) => string;
  readonly reset: (checkout: string) => void;
  readonly record: (checkout: string, base: string) => { diff: string; log: string };
  readonly log: (line: string) => void;
}

/** Reviewers may read and run read-only commands; run-slim's --offline list adds the reads and denies the network. */
const ALLOW = 'Agent Skill';
// Stryker runs are coordinated across Lars's sessions, which a reviewer cannot do; print mode cannot ask the user.
const DENY = 'AskUserQuestion Bash(npx stryker:*) Bash(stryker:*) Bash(npm run mutate:*) Bash(pnpm stryker:*) Bash(yarn stryker:*)';
const PLUGIN_REPO = 'LayZeeDK/thermos-claude-plugin';

export function runDir(ctx: Context, round: Round, run: Pick<Run, 'id'>): string {
  return join(ctx.root, round, ...run.id.split('/'));
}

function checkoutDir(ctx: Context, entry: Case): string {
  return join(ctx.root, 'repos', entry.key);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value instanceof Object && !Array.isArray(value);
}

function isFailed(result: unknown): boolean {
  return isRecord(result) && result['failed'] === true;
}

/**
 * The commit each arm runs in this round, fixed at the round's first run so a resumed round never mixes versions.
 */
export function armShas(ctx: Context, round: Round): Map<string, string> {
  const path = join(ctx.root, round, 'set.json');

  if (!existsSync(path)) {
    mkdirSync(join(ctx.root, round), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ arms: Object.fromEntries(ARMS.map((arm) => [arm.name, ctx.resolveRef(arm.ref)])) }, null, 2)}\n`);
  }

  const set = readJson(path);
  const arms = isRecord(set) && isRecord(set['arms']) ? set['arms'] : {};

  return new Map(
    ARMS.map((arm) => {
      const sha = arms[arm.name];

      if (typeof sha !== 'string') {
        throw new Error(`${path}: no commit for arm ${arm.name}`);
      }

      return [arm.name, sha];
    }),
  );
}

function armDir(ctx: Context, arm: Arm, sha: string): string {
  return join(ctx.root, 'arms', `${arm.name}-${sha.slice(0, 12)}`);
}

export interface Session {
  readonly result: string;
  readonly isError: boolean;
  readonly costUsd: number | null;
  readonly sessionId: string | null;
  readonly ms: number | null;
  readonly status: number | null;
}

/** Reads run-slim's --out file; a missing file or unparsable output reads as an error with no result. */
export function readSession(path: string): Session {
  const file = existsSync(path) ? readJson(path) : null;
  const record = isRecord(file) ? file : {};
  let output: unknown = null;

  try {
    output = typeof record['stdout'] === 'string' ? JSON.parse(record['stdout']) : null;
  } catch {
    // Unparsable output leaves output null.
  }

  const result = isRecord(output) ? output : {};

  return {
    result: typeof result['result'] === 'string' ? result['result'] : '',
    isError: result['is_error'] !== false,
    costUsd: typeof result['total_cost_usd'] === 'number' ? result['total_cost_usd'] : null,
    sessionId: typeof result['session_id'] === 'string' ? result['session_id'] : null,
    ms: typeof record['ms'] === 'number' ? record['ms'] : null,
    status: typeof record['status'] === 'number' ? record['status'] : null,
  };
}

export type Outcome = 'done' | 'ran' | 'failed' | 'limit';

/** Runs one review unless its result.json exists. A limit stop keeps its output aside and writes no result. */
export async function runOne(ctx: Context, round: Round, run: Run, plugin: string): Promise<Outcome> {
  const dir = runDir(ctx, round, run);

  if (existsSync(join(dir, 'result.json'))) {
    return 'done';
  }

  const checkout = checkoutDir(ctx, run.case);
  ctx.prepare(run.case, checkout);
  const before = ctx.changes(checkout);

  if (before !== '') {
    throw new Error(`${checkout} has changes before ${run.id}:\n${before}`);
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'prompt.md'), prompt(run));
  const sessionPath = join(dir, 'session.json');
  // prettier-ignore
  await ctx.runSlim([
    '--cwd', checkout, '--prompt-file', join(dir, 'prompt.md'), '--out', sessionPath, '--plugin-dir', plugin,
    '--offline', '--allow', ALLOW, '--deny', DENY, '--timeout-min', '30',
  ]);
  const session = readSession(sessionPath);

  if (isLimitStop(session.result)) {
    const stopped = readdirSync(dir).filter((name) => name.startsWith('session-limit-')).length;
    renameSync(sessionPath, join(dir, `session-limit-${stopped + 1}.json`));
    ctx.reset(checkout);
    ctx.log(`limit ${run.id}`);

    return 'limit';
  }

  const after = ctx.changes(checkout);
  ctx.reset(checkout);
  const failed = session.isError || session.status !== 0;
  const result = { id: run.id, model: run.model, effort: run.effort, failed, checkoutChanges: after, ...session };
  writeFileSync(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  ctx.log(`${failed ? 'failed' : 'ran'} ${run.id} $${session.costUsd ?? '?'}`);

  return failed ? 'failed' : 'ran';
}

export function selectRuns(ctx: Context, round: Round, only: RegExp): Run[] {
  return planRuns(ctx.cases, round, ctx.rounds).filter((run) => only.test(run.id));
}

/**
 * Runs the selected reviews: one case at a time per worker, since a case's runs share its checkout. After a limit stop
 * or an error no worker starts another run; a run in progress finishes before an error is thrown.
 */
export async function runAll(ctx: Context, round: Round, only: RegExp, concurrency: number): Promise<Outcome[]> {
  const shas = armShas(ctx, round);
  const runs = selectRuns(ctx, round, only);
  const plugins = new Map(
    ARMS.map((arm) => {
      // Stryker disable next-line StringLiteral: armShas returns a commit for every arm or throws, so the fallback is never used.
      const sha = shas.get(arm.name) ?? '';
      const dest = armDir(ctx, arm, sha);
      ctx.stage(sha, arm.dir, dest);

      return [arm.name, dest];
    }),
  );
  const queue = [...new Set(runs.map((run) => run.case.key))].map((key) => runs.filter((run) => run.case.key === key));
  const outcomes: Outcome[] = [];
  let stopped = false;
  const worker = async (): Promise<void> => {
    for (let batch = queue.shift(); batch !== undefined && !stopped; batch = queue.shift()) {
      for (const run of batch) {
        if (stopped) {
          break;
        }

        try {
          // Stryker disable next-line StringLiteral: plugins holds every arm of ARMS, which planRuns draws from, so the fallback is never used.
          const outcome = await runOne(ctx, round, run, plugins.get(run.arm.name) ?? '');
          outcomes.push(outcome);
          stopped ||= outcome === 'limit';
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  const failure = settled.find((entry) => entry.status === 'rejected');

  if (failure !== undefined) {
    throw failure.reason;
  }

  return outcomes;
}

/**
 * A case's labels, kept outside the judge's folder, where the judge's hook (judge-guard.ts) lets it neither read nor
 * write them.
 */
export function labelsPath(ctx: Context, round: Round, key: string): string {
  return join(ctx.root, round, 'labels', `${key}.json`);
}

/** The run ids a judged case's verdicts label; undefined while the case is not judged. */
function judgedIds(ctx: Context, round: Round, entry: Case): string[] | undefined {
  const judgeDir = join(ctx.root, round, 'judge', entry.key);

  return existsSync(join(judgeDir, 'verdicts.json')) ? Object.values(readLabels(labelsPath(ctx, round, entry.key))) : undefined;
}

/**
 * Moves the files of the matching failed runs into an `aside-<n>` folder, so `run` runs them again. Refuses, before
 * moving any, when a judged case's verdicts label one of them: its new report would need a new judge.
 */
export function setAside(ctx: Context, round: Round, only: RegExp): string[] {
  const failed = selectRuns(ctx, round, only).filter((run) => {
    const resultPath = join(runDir(ctx, round, run), 'result.json');

    return existsSync(resultPath) && isFailed(readJson(resultPath));
  });
  const judged = failed.filter((run) => judgedIds(ctx, round, run.case)?.includes(run.id));

  if (judged.length > 0) {
    throw new Error(`judged, so not set aside: ${judged.map((run) => run.id).join(', ')}`);
  }

  return failed.map((run) => {
    const dir = runDir(ctx, round, run);
    const files = readdirSync(dir).filter((name) => !name.startsWith('aside-'));
    const aside = join(dir, `aside-${readdirSync(dir).length - files.length + 1}`);
    mkdirSync(aside);

    for (const name of files) {
      renameSync(join(dir, name), join(aside, name));
    }

    return run.id;
  });
}

/** Writes each finished run's reviewer reports to reports.md and its synthesis to synthesis.md; returns problems. */
export function writeReports(ctx: Context, round: Round): string[] {
  return planRuns(ctx.cases, round, ctx.rounds).flatMap((run) => {
    const dir = runDir(ctx, round, run);

    if (!existsSync(join(dir, 'result.json'))) {
      return [];
    }

    const session = readSession(join(dir, 'session.json'));
    writeFileSync(join(dir, 'synthesis.md'), session.result);
    const subagents = session.sessionId === null ? null : findSubagentsDir(ctx.projectsRoot, session.sessionId);
    const reports = subagents === null ? [] : reviewerReports(subagents, /thermo-nuclear/);
    writeFileSync(join(dir, 'reports.md'), reports.map((report) => `## Reviewer report\n\n${report.report ?? '(no report)'}`).join('\n\n---\n\n'));
    const short = reports.filter((report) => report.report === null || report.report.length < 200);

    if (reports.length === 2 && short.length === 0) {
      return [];
    }

    return [`${run.id}: ${reports.length} reviewers, ${short.length} without a report`];
  });
}

/** Prior verdicts for a case, from the recovered lenses measurement, if any. */
function knownVerdicts(knownRoot: string, key: string): string | null {
  if (!existsSync(knownRoot)) {
    return null;
  }

  const found = readdirSync(knownRoot)
    .map((group) => join(knownRoot, group, 'judge', key, 'verdicts.json'))
    .find((path) => existsSync(path));

  return found ?? null;
}

function hasReports(ctx: Context, round: Round, id: string): boolean {
  return existsSync(join(runDir(ctx, round, { id }), 'reports.md'));
}

/** A run's reports as its case's judge reads them. */
function judgedText(ctx: Context, round: Round, entry: Case, id: string): string {
  const text = readFileSync(join(runDir(ctx, round, { id }), 'reports.md'), 'utf8');

  // A change to the Thermos plugins themselves names them in its code, so its reports keep the names.
  return entry.repo === PLUGIN_REPO ? text : scrub(text);
}

/**
 * Labels each case's reports for a blind judge and writes the judge's brief and the case's label mapping; returns the
 * briefs written, and for a judged case, whose labels it keeps, a line naming the runs its judge has not seen and the
 * labelled runs whose reports are gone.
 */
export function blind(ctx: Context, round: Round, knownRoot: string): string[] {
  const template = readFileSync(join(import.meta.dirname, 'judge-brief.md'), 'utf8');

  return ctx.cases.flatMap((entry) => {
    const runs = planRuns([entry], round, ctx.rounds).filter((run) => hasReports(ctx, round, run.id));
    const labelled = judgedIds(ctx, round, entry);

    if (labelled !== undefined) {
      const unseen = runs.map((run) => run.id).filter((id) => !labelled.includes(id));
      const gone = labelled.filter((id) => !hasReports(ctx, round, id));

      return [`kept ${entry.key}: already judged; not judged: ${unseen.join(', ') || 'none'}; reports gone: ${gone.join(', ') || 'none'}`];
    }

    if (runs.length === 0) {
      return [];
    }

    const judgeDir = join(ctx.root, round, 'judge', entry.key);
    mkdirSync(judgeDir, { recursive: true });

    for (const name of readdirSync(judgeDir).filter((file) => /^R\d+\.md$/.test(file))) {
      rmSync(join(judgeDir, name));
    }

    const labels = labelRuns(runs.map((run) => run.id));

    for (const [label, id] of labels) {
      writeFileSync(join(judgeDir, `${label}.md`), judgedText(ctx, round, entry, id));
    }

    mkdirSync(join(ctx.root, round, 'labels'), { recursive: true });
    writeFileSync(labelsPath(ctx, round, entry.key), `${JSON.stringify(Object.fromEntries(labels), null, 2)}\n`);
    const { diff, log } = ctx.record(checkoutDir(ctx, entry), entry.base);
    writeFileSync(join(judgeDir, 'diff.patch'), diff);
    writeFileSync(join(judgeDir, 'log.txt'), log);
    const known = knownVerdicts(knownRoot, entry.key);
    const values: Record<string, string> = {
      INPUT_DIR: judgeDir,
      SCOPE: `${change(entry)}.`,
      CHECKOUT: checkoutDir(ctx, entry),
      OUTPUT: join(judgeDir, 'verdicts.json'),
      DIFF: entry.key,
      KNOWN: known === null ? 'none' : `\`${known}\``,
    };
    // The judge's hook (judge-guard.ts) lets it read only these paths.
    writeFileSync(join(judgeDir, 'allowed.txt'), `${[judgeDir, checkoutDir(ctx, entry), ...(known === null ? [] : [known])].join('\n')}\n`);
    const brief = join(judgeDir, 'brief.md');
    writeFileSync(brief, template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match));

    return [brief];
  });
}

function readLabels(path: string): Record<string, string> {
  const mapping = readJson(path);
  const entries = isRecord(mapping) ? Object.entries(mapping) : [];
  const labels = entries.flatMap(([label, id]) => (typeof id === 'string' ? [[label, id] as const] : []));

  if (labels.length === 0 || labels.length !== entries.length) {
    throw new Error(`${path}: expected labels mapped to run ids`);
  }

  return Object.fromEntries(labels);
}

/**
 * Scores every judged case of the round and writes scores.json; returns the per-run rows and the pooled cells. Refuses
 * a label whose run's reports changed after blinding, since its verdicts judged the earlier text.
 */
export function score(ctx: Context, round: Round): { rows: Row[]; pooled: Pooled[] } {
  const rows = ctx.cases.flatMap((entry) => {
    const judgeDir = join(ctx.root, round, 'judge', entry.key);
    const path = join(judgeDir, 'verdicts.json');

    if (!existsSync(path)) {
      return [];
    }

    const labelsFile = labelsPath(ctx, round, entry.key);
    const labels = readLabels(labelsFile);

    // Catches a labels file edited by hand; it cannot catch one that drops a run along with its verdicts.
    if (JSON.stringify(labelRuns(Object.values(labels))) !== JSON.stringify(Object.entries(labels))) {
      throw new Error(`${labelsFile}: does not hold the labels blind gives these runs`);
    }

    const changed = Object.entries(labels).filter(
      ([label, id]) => !hasReports(ctx, round, id) || readFileSync(join(judgeDir, `${label}.md`), 'utf8') !== judgedText(ctx, round, entry, id),
    );

    if (changed.length > 0) {
      throw new Error(`${judgeDir}: reports changed after judging: ${changed.map(([label, id]) => `${label} (${id})`).join(', ')}`);
    }

    return scoreDiff(parseVerdicts(readFileSync(path, 'utf8')), labels);
  });
  const pooled = pool(rows);
  writeFileSync(join(ctx.root, round, 'scores.json'), `${JSON.stringify({ rows, pooled }, null, 2)}\n`);

  return { rows, pooled };
}

/** One line per run of the round: pending, done, failed or limit-stopped. */
export function status(ctx: Context, round: Round, only: RegExp): string[] {
  return selectRuns(ctx, round, only).map((run) => {
    const dir = runDir(ctx, round, run);
    const resultPath = join(dir, 'result.json');

    if (existsSync(resultPath)) {
      return `${isFailed(readJson(resultPath)) ? 'failed ' : 'done   '} ${run.id}`;
    }

    const limited = existsSync(dir) && readdirSync(dir).some((name) => name.startsWith('session-limit-'));

    return `${limited ? 'limit  ' : 'pending'} ${run.id}`;
  });
}

function isRoundName(value: string | undefined): value is Round {
  return ROUND_NAMES.some((round) => round === value);
}

/** The command line; returns the process exit code. */
export async function main(argv: readonly string[], ctx: Context): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { only: { type: 'string' }, concurrency: { type: 'string', default: '2' }, known: { type: 'string' } },
  });
  const [command, round] = positionals;
  const only = new RegExp(values.only ?? '');
  const concurrency = Number(values.concurrency);

  if (!isRoundName(round) || !Number.isInteger(concurrency) || concurrency < 1) {
    ctx.log('usage: eval.ts <prepare|status|run|rerun|reports|blind|score> <default|low> [--only <regex>] [--concurrency <n>] [--known <dir>]');

    return 2;
  }

  switch (command) {
    case 'prepare': {
      for (const entry of ctx.cases.filter((candidate) => candidate.rounds.includes(round) && only.test(candidate.key))) {
        ctx.prepare(entry, checkoutDir(ctx, entry));
        ctx.log(`prepared ${entry.key}`);
      }

      return 0;
    }

    case 'status': {
      status(ctx, round, only).forEach((line) => ctx.log(line));

      return 0;
    }

    case 'rerun': {
      ctx.log(`set aside: ${setAside(ctx, round, only).join(', ') || 'none'}`);

      return (await runAll(ctx, round, only, concurrency)).includes('limit') ? 3 : 0;
    }

    case 'run': {
      return (await runAll(ctx, round, only, concurrency)).includes('limit') ? 3 : 0;
    }

    case 'reports': {
      const problems = writeReports(ctx, round);
      problems.forEach((line) => ctx.log(line));

      return problems.length === 0 ? 0 : 1;
    }

    case 'blind': {
      blind(ctx, round, values.known ?? join(ctx.repoRoot, 'plans', 'measurements')).forEach((line) => ctx.log(line));

      return 0;
    }

    case 'score': {
      const { pooled } = score(ctx, round);
      const pct = (value: number | null): string => (value === null ? '-' : `${Math.round(value * 100)}%`);
      pooled.forEach((cell) =>
        ctx.log(
          `${cell.cell} runs=${cell.runs} medium+=${cell.mediumPlus}/${cell.mediumPlusTotal} ` +
            `wRecall=${pct(cell.weightedRecall)} wPrecision=${pct(cell.weightedPrecision)}`,
        ),
      );

      return 0;
    }

    default: {
      ctx.log(`unknown command ${command}`);

      return 2;
    }
  }
}

type SpawnChild = (command: string, args: readonly string[], options: SpawnOptions) => EventEmitter;

/** The context the command line runs with: real git, GitHub checkouts and run-slim sessions. */
export function liveContext(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  runSlim = join(home, '.claude', 'references', 'slim-claude-p', 'run-slim.ts'),
  spawnChild: SpawnChild = spawn,
): Context {
  const repoRoot = join(import.meta.dirname, '..', '..');

  return {
    // On C:, which has room for the cases' dependency installs (the D: Dev Drive had 13 GB free on 2026-12-12).
    root: env['THERMOS_EVALS_ROOT'] ?? 'C:/tmp/slim-claude-p/thermos-evals',
    repoRoot,
    cases: parseCases(readFileSync(join(import.meta.dirname, 'cases.json'), 'utf8')),
    rounds: ROUNDS,
    projectsRoot: join(home, '.claude', 'projects'),
    runSlim: (args) =>
      new Promise((resolve) => {
        const child = spawnChild(process.execPath, [runSlim, ...args], { stdio: 'inherit', windowsHide: true });
        child.on('close', resolve);
      }),
    resolveRef: (ref) => git(repoRoot, ['rev-parse', ref]),
    stage: (sha, dir, dest) => stageArm(repoRoot, sha, dir, dest),
    prepare: (entry, dest) => prepareCheckout(entry, dest, githubRemote(entry.repo)),
    changes,
    reset: resetCheckout,
    record: changeRecord,
    log: (line) => console.log(line),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), liveContext(process.env, homedir()));
}
