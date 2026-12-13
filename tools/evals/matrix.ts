export const ROUND_NAMES = ['default', 'low'] as const;
export type Round = (typeof ROUND_NAMES)[number];

export const MODELS = ['opus', 'sonnet'] as const;
export type Model = (typeof MODELS)[number];

/** One judged change: a public repository's base and head commits. */
export interface Case {
  readonly key: string;
  readonly repo: string;
  /** How the prompt names the change, such as "PR #35143". */
  readonly change: string;
  readonly base: string;
  readonly head: string;
  /** Commits from base to head; the checkout fetches this many plus the base. */
  readonly commits: number;
  /** A shell command that installs the checkout's dependencies, when the review needs them. */
  readonly install?: string;
  readonly rounds: readonly Round[];
}

export interface Arm {
  readonly name: string;
  /** The git ref of this repository whose plugin folder the arm runs. */
  readonly ref: string;
  readonly dir: string;
  readonly command: string;
}

export const ARMS: readonly Arm[] = [
  { name: 'thermos', ref: 'main', dir: 'plugins/thermos', command: '/thermos:thermos' },
  {
    name: 'thermos-claude',
    ref: 'HEAD',
    dir: 'plugins/thermos-experimental',
    command: '/thermos-experimental:thermos-claude',
  },
];

export type Rounds = Readonly<Record<Round, { readonly effort: string | null; readonly runsPerCell: number }>>;

/**
 * Lars, 2026-12-12: default effort for the main round; the low round is a harm check. Lars, 2026-12-13, "1-2: OK": the
 * low round gets two more runs per cell, after its first run showed lower recall for thermos-claude on both models.
 */
export const ROUNDS: Rounds = {
  default: { effort: null, runsPerCell: 2 },
  low: { effort: 'low', runsPerCell: 3 },
};

export interface Run {
  readonly id: string;
  readonly case: Case;
  readonly arm: Arm;
  readonly model: Model;
  readonly k: number;
  readonly effort: string | null;
}

const SHA = /^[0-9a-f]{40}$/;
const KEY = /^[a-z0-9]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRound(value: unknown): value is Round {
  return ROUND_NAMES.some((round) => round === value);
}

function text(entry: Record<string, unknown>, field: string, pattern: RegExp, where: string): string {
  const value = entry[field];

  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`${where}: ${field} must match ${pattern}`);
  }

  return value;
}

/** Reads cases.json, refusing any entry that would put a malformed value into a git command or a prompt. */
export function parseCases(json: string): Case[] {
  const list: unknown = JSON.parse(json);

  if (!Array.isArray(list)) {
    throw new Error('cases: expected a list');
  }

  const cases = list.map((entry: unknown, index): Case => {
    const where = `cases[${index}]`;

    if (!isRecord(entry)) {
      throw new Error(`${where}: expected an object`);
    }

    const { commits, install, rounds } = entry;

    if (typeof commits !== 'number' || !Number.isInteger(commits) || commits < 1) {
      throw new Error(`${where}: commits must be a positive integer`);
    }

    if (install !== undefined && typeof install !== 'string') {
      throw new Error(`${where}: install must be a string`);
    }

    if (!Array.isArray(rounds) || !rounds.every(isRound)) {
      throw new Error(`${where}: rounds must list ${ROUND_NAMES.join(' or ')}`);
    }

    return {
      key: text(entry, 'key', KEY, where),
      repo: text(entry, 'repo', /^[\w.-]+\/[\w.-]+$/, where),
      change: text(entry, 'change', /^[^`\n]+$/, where),
      base: text(entry, 'base', SHA, where),
      head: text(entry, 'head', SHA, where),
      commits,
      ...(install === undefined ? {} : { install }),
      rounds,
    };
  });
  const keys = cases.map((entry) => entry.key);
  const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);

  if (duplicate !== undefined) {
    throw new Error(`cases: duplicate key ${duplicate}`);
  }

  return cases;
}

/** Every run of a round: each case in the round, times each arm, model and run number. */
export function planRuns(cases: readonly Case[], round: Round, rounds: Rounds): Run[] {
  const { effort, runsPerCell } = rounds[round];

  return cases
    .filter((entry) => entry.rounds.includes(round))
    .flatMap((entry) =>
      ARMS.flatMap((arm) =>
        MODELS.flatMap((model) =>
          Array.from({ length: runsPerCell }, (_, index) => ({
            id: `${entry.key}/${arm.name}/${model}/run-${index + 1}`,
            case: entry,
            arm,
            model,
            k: index + 1,
            effort,
          })),
        ),
      ),
    );
}

/** What the case changes, as the judge reads it: the change, its repository, base and head. */
export function change(entry: Case): string {
  return `${entry.change} of ${entry.repo} (base ${entry.base.slice(0, 10)}, head ${entry.head.slice(0, 10)})`;
}

/** The scope sentence both arms receive, so the arms differ only in the command. */
export function scope(entry: Case): string {
  return `${change(entry)}, checked out here as HEAD; diff it with \`git diff ${entry.base}..HEAD\`.`;
}

export function prompt(run: Run): string {
  const effort = run.effort === null ? '' : ` --effort ${run.effort}`;

  return `${run.arm.command} ${scope(run.case)} --model ${run.model}${effort}\n`;
}

/** The result text of a session that a usage limit stopped (the TDDux harness's pattern). */
export function isLimitStop(result: string): boolean {
  return /^You['’]ve hit your .*limit/.test(result.trim());
}
