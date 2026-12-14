import { createHash } from 'node:crypto';

/** Removes the names that tell which arm wrote a report, for diffs that do not change the Thermos plugins themselves. */
export function scrub(text: string): string {
  return text
    .replace(/`?thermos(?:-experimental)?:[\w-]+`?/g, 'a reviewer')
    .replace(/`?(?:claude-)?thermo-nuclear-[\w-]+`?/g, 'a reviewer')
    .replace(/thermo[- ]?nuclear(?: code[- ]quality)?(?: review(?:er)?)?/gi, 'Review')
    .replace(/\bthermos(?:-experimental|-claude)?\b/gi, 'the review');
}

/** Run ids in a stable shuffled order (by the SHA-256 of each id), labelled R01, R02, ...; the same ids always get the same labels. */
export function labelRuns(ids: readonly string[]): [label: string, id: string][] {
  return ids
    .map((id) => ({ id, key: createHash('sha256').update(id).digest('hex') }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ id }, index) => [`R${String(index + 1).padStart(2, '0')}`, id]);
}

export type Severity = 'high' | 'medium' | 'low';

export type Issue =
  | { readonly id: string; readonly verdict: 'CONFIRMED'; readonly severity: Severity }
  | { readonly id: string; readonly verdict: 'REFUTED' | 'UNVERIFIABLE'; readonly severity: null };

type ConfirmedIssue = Extract<Issue, { verdict: 'CONFIRMED' }>;

function isConfirmed(issue: Issue): issue is ConfirmedIssue {
  return issue.verdict === 'CONFIRMED';
}

export interface JudgedRun {
  readonly findings: number;
  readonly issues: readonly string[];
  readonly claimed: Readonly<Record<string, Severity>>;
}

export interface Verdicts {
  readonly issues: readonly Issue[];
  readonly runs: Readonly<Record<string, JudgedRun>>;
}

export interface Row {
  readonly id: string;
  readonly findings: number;
  readonly confirmed: number;
  readonly mediumPlus: number;
  readonly mediumPlusTotal: number;
  readonly refuted: number;
  /** Severity weights (high 3, medium 2, low 1) of the confirmed issues this run found and of all confirmed issues. */
  readonly wConfirmed: number;
  readonly wTotal: number;
  /** Weights of the severities this run claimed for its confirmed and its refuted issues. */
  readonly claimedConfirmed: number;
  readonly claimedRefuted: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSeverity(value: unknown): value is Severity {
  return value === 'high' || value === 'medium' || value === 'low';
}

function parseIssue(value: unknown, index: number): Issue {
  const where = `issues[${index}]`;

  if (!isRecord(value) || typeof value['id'] !== 'string') {
    throw new Error(`${where}: expected an object with an id`);
  }

  const { id, verdict, severity } = value;

  if (verdict === 'CONFIRMED' && isSeverity(severity)) {
    return { id, verdict, severity };
  }

  if ((verdict === 'REFUTED' || verdict === 'UNVERIFIABLE') && severity === null) {
    return { id, verdict, severity };
  }

  throw new Error(`${where}: a CONFIRMED issue needs a severity, any other verdict a null one`);
}

function parseRun(value: unknown, label: string): JudgedRun {
  if (!isRecord(value)) {
    throw new Error(`runs.${label}: expected an object`);
  }

  const { findings, issues, claimed } = value;

  if (typeof findings !== 'number' || !Array.isArray(issues) || !issues.every((id) => typeof id === 'string') || !isRecord(claimed)) {
    throw new Error(`runs.${label}: expected findings, issues and claimed`);
  }

  const severities = Object.entries(claimed).flatMap(([id, severity]) => (isSeverity(severity) ? [[id, severity] as const] : []));

  if (severities.length !== Object.keys(claimed).length) {
    throw new Error(`runs.${label}: a claimed severity is not high, medium or low`);
  }

  return { findings, issues, claimed: Object.fromEntries(severities) };
}

/** Reads a judge's verdicts.json, refusing a shape the scoring would misread. */
export function parseVerdicts(json: string): Verdicts {
  const value: unknown = JSON.parse(json);

  if (!isRecord(value) || !Array.isArray(value['issues']) || !isRecord(value['runs'])) {
    throw new Error('verdicts: expected issues and runs');
  }

  return {
    issues: value['issues'].map(parseIssue),
    runs: Object.fromEntries(Object.entries(value['runs']).map(([label, run]) => [label, parseRun(run, label)])),
  };
}

const WEIGHT: Readonly<Record<Severity, number>> = { high: 3, medium: 2, low: 1 };

function isMediumPlus(issue: Issue): boolean {
  return issue.severity === 'high' || issue.severity === 'medium';
}

function weight(issue: ConfirmedIssue): number {
  return WEIGHT[issue.severity];
}

/** One row per judged run of a diff, mapping each label back to its run id. */
export function scoreDiff(verdicts: Verdicts, labels: Readonly<Record<string, string>>): Row[] {
  const byId = new Map(verdicts.issues.map((issue) => [issue.id, issue]));
  const confirmed = verdicts.issues.filter(isConfirmed);
  const wTotal = confirmed.reduce((sum, issue) => sum + weight(issue), 0);
  const mediumPlusTotal = confirmed.filter(isMediumPlus).length;
  const unjudged = Object.keys(labels).filter((label) => !(label in verdicts.runs));

  if (unjudged.length > 0) {
    throw new Error(`no verdicts for ${unjudged.join(', ')}`);
  }

  return Object.entries(verdicts.runs).map(([label, run]) => {
    const id = labels[label];

    if (id === undefined) {
      throw new Error(`no run for label ${label}`);
    }

    const found = [...new Set(run.issues)].map((issueId) => {
      const issue = byId.get(issueId);

      if (issue === undefined) {
        throw new Error(`${label} names unknown issue ${issueId}`);
      }

      return issue;
    });
    const hits = found.filter(isConfirmed);
    const misses = found.filter((issue) => issue.verdict === 'REFUTED');
    const claimedWeight = (issue: Issue): number => {
      const severity = run.claimed[issue.id];

      if (severity === undefined) {
        throw new Error(`${label} claims no severity for ${issue.id}`);
      }

      return WEIGHT[severity];
    };
    const claimed = (list: readonly Issue[]): number => list.reduce((sum, issue) => sum + claimedWeight(issue), 0);

    return {
      id,
      findings: run.findings,
      confirmed: hits.length,
      mediumPlus: hits.filter(isMediumPlus).length,
      mediumPlusTotal,
      refuted: misses.length,
      wConfirmed: hits.reduce((sum, issue) => sum + weight(issue), 0),
      wTotal,
      claimedConfirmed: claimed(hits),
      claimedRefuted: claimed(misses),
    };
  });
}

export interface Pooled {
  readonly cell: string;
  readonly runs: number;
  readonly mediumPlus: number;
  readonly mediumPlusTotal: number;
  readonly weightedRecall: number | null;
  readonly weightedPrecision: number | null;
}

/**
 * Sums rows per arm and model (a run id is `<case>/<arm>/<model>/run-<k>`), so a diff with more severe issues counts
 * more. Low findings weigh least and never decide a comparison on their own (Lars).
 */
export function pool(rows: readonly Row[]): Pooled[] {
  const cells = new Map<string, Row[]>();

  for (const row of rows) {
    const [, arm, model] = row.id.split('/');
    const cell = `${arm}/${model}`;
    cells.set(cell, [...(cells.get(cell) ?? []), row]);
  }

  return [...cells]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cell, list]) => {
      const sum = (pick: (row: Row) => number): number => list.reduce((total, row) => total + pick(row), 0);
      const wTotal = sum((row) => row.wTotal);
      const claimed = sum((row) => row.claimedConfirmed) + sum((row) => row.claimedRefuted);

      return {
        cell,
        runs: list.length,
        mediumPlus: sum((row) => row.mediumPlus),
        mediumPlusTotal: sum((row) => row.mediumPlusTotal),
        weightedRecall: wTotal === 0 ? null : sum((row) => row.wConfirmed) / wTotal,
        weightedPrecision: claimed === 0 ? null : sum((row) => row.claimedConfirmed) / claimed,
      };
    });
}
