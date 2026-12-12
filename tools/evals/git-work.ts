import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import type { Case } from './matrix.ts';

const MAX_BUFFER = 256 * 1024 * 1024;

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true }).trim();
}

/**
 * Writes the files under `dir` at commit `sha` of `repo` into `dest`, so the arm runs that commit whatever the working
 * tree holds. A finished folder is kept; a half-written one never becomes `dest`, since it is staged beside it first.
 */
export function stageArm(repo: string, sha: string, dir: string, dest: string): void {
  if (existsSync(dest)) {
    return;
  }

  const files = git(repo, ['ls-tree', '-r', '--name-only', '-z', sha, '--', dir]).split('\0').filter(Boolean);

  if (files.length === 0) {
    throw new Error(`${sha} has no files under ${dir}`);
  }

  const partial = `${dest}.partial`;
  rmSync(partial, { recursive: true, force: true });

  for (const file of files) {
    const target = join(partial, relative(dir, file));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync('git', ['-C', repo, 'show', `${sha}:${file}`], { maxBuffer: MAX_BUFFER, windowsHide: true }));
  }

  renameSync(partial, dest);
}

/** Lists what a run changed in the checkout; empty when the tree is clean. */
export function changes(checkout: string): string {
  return git(checkout, ['status', '--porcelain']);
}

/** Puts the checkout back at its head after a run: reverts tracked edits and deletes untracked files that are not ignored. */
export function resetCheckout(checkout: string): void {
  git(checkout, ['reset', '--hard', '--quiet', 'HEAD']);
  git(checkout, ['clean', '-fdq']);
}

/**
 * Makes `dest` a checkout of the case's head that holds the base and the commits between, and nothing later, so a
 * reviewer cannot read the fixes that the judging scores against. An existing checkout must already be at the head.
 */
export function prepareCheckout(entry: Case, dest: string, remote = `https://github.com/${entry.repo}.git`): void {
  if (existsSync(dest)) {
    const head = git(dest, ['rev-parse', 'HEAD']);

    if (head !== entry.head) {
      throw new Error(`${dest} is at ${head}, not ${entry.head}`);
    }

    return;
  }

  const partial = `${dest}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  git(partial, ['init', '--quiet']);
  git(partial, ['fetch', '--quiet', `--depth=${entry.commits + 1}`, remote, entry.head]);
  git(partial, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', 'FETCH_HEAD']);
  git(partial, ['cat-file', '-e', `${entry.base}^{commit}`]);

  if (entry.install !== undefined) {
    const result = spawnSync(entry.install, { cwd: partial, shell: true, stdio: 'inherit', windowsHide: true });

    if (result.status !== 0) {
      throw new Error(`${entry.key}: "${entry.install}" exited with ${result.status}`);
    }

    // An install can rewrite tracked files (Yarn reformats package.json); the review must see the head as committed.
    git(partial, ['reset', '--hard', '--quiet', 'HEAD']);
  }

  renameSync(partial, dest);
}
