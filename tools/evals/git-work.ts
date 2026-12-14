import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import type { Case } from './matrix.ts';

function gitBytes(cwd: string, args: readonly string[]): Buffer {
  // Stryker disable next-line BooleanLiteral: a child that is not detached shares the parent's console, so there is no window to hide.
  return execFileSync('git', ['-C', cwd, ...args], { maxBuffer: Infinity, windowsHide: true });
}

export function git(cwd: string, args: readonly string[]): string {
  return gitBytes(cwd, args).toString('utf8').trim();
}

export function githubRemote(repo: string): string {
  return `https://github.com/${repo}.git`;
}

const installEnvNames = new Set([
  'appdata',
  'comspec',
  'home',
  'http_proxy',
  'https_proxy',
  'lang',
  'localappdata',
  'no_proxy',
  'node_extra_ca_certs',
  'path',
  'pathext',
  'programdata',
  'ssl_cert_file',
  'systemdrive',
  'systemroot',
  'temp',
  'tmp',
  'tmpdir',
  'userprofile',
  'windir',
]);

/**
 * The variables a case's install may see: those a shell, Node.js, fnm and a package manager need, including a proxy
 * and extra CA certificates, and no tokens or keys beyond credentials a proxy URL carries.
 */
export function installEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => installEnvNames.has(name.toLowerCase()) || name.toUpperCase().startsWith('FNM_')),
  );
}

/**
 * Writes the files under `dir` at commit `sha` of `repo` into `dest`, so the arm runs that commit whatever the working
 * tree holds. A finished folder is kept; a half-written one never becomes `dest`, since it is staged beside it first.
 */
export function stageArm(repo: string, sha: string, dir: string, dest: string): void {
  if (existsSync(dest)) {
    return;
  }

  const files = git(repo, ['ls-tree', '-r', '--full-tree', '--name-only', '-z', sha, '--', dir]).split('\0').filter(Boolean);

  if (files.length === 0) {
    throw new Error(`${sha} has no files under ${dir}`);
  }

  const partial = `${dest}.partial`;
  rmSync(partial, { recursive: true, force: true });

  for (const file of files) {
    const target = join(partial, relative(dir, file));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, gitBytes(repo, ['show', `${sha}:${file}`]));
  }

  renameSync(partial, dest);
}

/** The change as its judge reads it, so the judge needs no shell: the diff from the base to the head, and the commits. */
export function changeRecord(checkout: string, base: string): { diff: string; log: string } {
  return { diff: `${git(checkout, ['diff', `${base}..HEAD`])}\n`, log: `${git(checkout, ['log', `${base}..HEAD`])}\n` };
}

/** Where a checkout records the ignored paths its install left, inside `.git` so no clean or reset touches it. */
function ignoredRecord(checkout: string): string {
  return join(checkout, '.git', 'eval-ignored');
}

/** The ignored paths in the checkout, NUL-separated as git prints them unquoted; a wholly ignored folder is one entry. */
function ignoredNow(checkout: string): string {
  return gitBytes(checkout, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).toString('utf8');
}

function recordIgnored(checkout: string): void {
  writeFileSync(ignoredRecord(checkout), ignoredNow(checkout));
}

/**
 * The ignored paths a run added since the install; the record and the listing both split to a last empty entry, so
 * the empty entry is always known. shortcut: a file added inside an ignored folder the install already made (such as
 * node_modules) does not show; list files instead of folders if a case's runs write there.
 */
function addedIgnored(checkout: string): string[] {
  const known = new Set(readFileSync(ignoredRecord(checkout), 'utf8').split('\0'));

  return ignoredNow(checkout)
    .split('\0')
    .filter((entry) => !known.has(entry));
}

/**
 * Lists what a run changed in the checkout, the ignored paths it added included as `!! <path>`; empty when clean.
 * Needs the record of ignored paths that prepareCheckout writes.
 */
export function changes(checkout: string): string {
  return [git(checkout, ['status', '--porcelain']), ...addedIgnored(checkout).map((entry) => `!! ${entry}`)]
    .filter(Boolean)
    .join('\n');
}

/**
 * Puts the checkout back at its head after a run: reverts tracked edits, deletes untracked files, and deletes the
 * ignored paths the run added, keeping those the install left.
 */
export function resetCheckout(checkout: string): void {
  git(checkout, ['reset', '--hard', '--quiet', 'HEAD']);
  git(checkout, ['clean', '-fdq']);
  // Each path is removed as written, so a name holding a wildcard cannot widen to files the install left.
  for (const added of addedIgnored(checkout)) {
    rmSync(join(checkout, added), { recursive: true });
  }
}

/**
 * Makes `dest` a checkout of the case's head that holds the base and the commits between, and nothing later, so a
 * reviewer cannot read the fixes that the judging scores against. An existing checkout must already be at the head.
 */
export function prepareCheckout(entry: Case, dest: string, remote: string): void {
  if (existsSync(dest)) {
    const head = git(dest, ['rev-parse', 'HEAD']);

    if (head !== entry.head) {
      throw new Error(`${dest} is at ${head}, not ${entry.head}`);
    }

    // shortcut: a checkout prepared before the record existed takes its ignored paths as they are now, so ignored
    // files an earlier run left stay; prepare such a checkout again if its runs wrote ignored files.
    if (!existsSync(ignoredRecord(dest))) {
      recordIgnored(dest);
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
    const result = spawnSync(entry.install, {
      cwd: partial,
      env: installEnv(process.env),
      shell: true,
      stdio: 'inherit',
      // Stryker disable next-line BooleanLiteral: a child that is not detached shares the parent's console, so there is no window to hide.
      windowsHide: true,
    });

    if (result.status !== 0) {
      throw new Error(`${entry.key}: "${entry.install}" exited with ${result.status}`);
    }

    // An install can rewrite tracked files (Yarn reformats package.json); the review must see the head as committed.
    git(partial, ['reset', '--hard', '--quiet', 'HEAD']);
  }

  recordIgnored(partial);
  const left = changes(partial);

  // Every run refuses a checkout with changes, so an install that leaves files git does not ignore fails here, once.
  if (left !== '') {
    throw new Error(`${entry.key}: "${entry.install}" left files that git does not ignore:\n${left}`);
  }

  renameSync(partial, dest);
}
