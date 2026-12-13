import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { changeRecord, changes, git, githubRemote, installEnv, prepareCheckout, resetCheckout, stageArm } from './git-work.ts';
import type { Case } from './matrix.ts';

// The fixtures run git without the user's global config, whose hooks start a shell on every commit and checkout.
const gitConfig = join(mkdtempSync(join(tmpdir(), 'evals-gitconfig-')), 'config');
writeFileSync(gitConfig, '');
process.env['GIT_CONFIG_GLOBAL'] = gitConfig;
process.env['GIT_CONFIG_NOSYSTEM'] = '1';

/**
 * A repository with four commits: one before the base, the base, a change to the plugin, and a later commit a reviewer
 * must not see.
 */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'evals-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'plugins', 'p', 'skills', 's'), { recursive: true });
  git(repo, ['init', '--quiet', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'test']);
  git(repo, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const commit = (message: string): string => {
    git(repo, ['add', '-A']);
    git(repo, ['commit', '--quiet', '-m', message]);

    return git(repo, ['rev-parse', 'HEAD']);
  };
  writeFileSync(join(repo, 'first.txt'), 'before the base\n');
  commit('first');
  writeFileSync(join(repo, 'plugins', 'p', 'plugin.json'), '{"v":1}\n');
  writeFileSync(join(repo, 'plugins', 'p', 'skills', 's', 'SKILL.md'), 'old\n');
  writeFileSync(join(repo, 'other.txt'), 'x\n');
  writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  const base = commit('base');
  writeFileSync(join(repo, 'plugins', 'p', 'skills', 's', 'SKILL.md'), 'new\n');
  const head = commit('change');
  writeFileSync(join(repo, 'later.txt'), 'the fix\n');
  commit('later');
  const entry: Case = { key: 'c1', repo: 'org/repo', change: 'PR #1', base, head, commits: 1, rounds: ['default'] };

  return { root, repo, base, head, entry, remote: pathToFileURL(repo).href };
}

describe('stageArm', () => {
  it('writes the folder as the commit holds it, ignoring the working tree', (t) => {
    const { root, repo, base } = setup(t);
    writeFileSync(join(repo, 'plugins', 'p', 'plugin.json'), 'dirty\n');
    const dest = join(root, 'arm');

    stageArm(repo, base, 'plugins/p', dest);

    assert.equal(readFileSync(join(dest, 'plugin.json'), 'utf8'), '{"v":1}\n');
    assert.equal(readFileSync(join(dest, 'skills', 's', 'SKILL.md'), 'utf8'), 'old\n');
    assert.deepEqual(readdirSync(root).sort(), ['arm', 'repo']);
  });

  it('keeps a staged folder and replaces a partial one', (t) => {
    const { root, repo, base, head } = setup(t);
    const dest = join(root, 'arm');
    mkdirSync(`${dest}.partial`);
    writeFileSync(join(`${dest}.partial`, 'stale.txt'), 'x');
    stageArm(repo, base, 'plugins/p', dest);

    stageArm(repo, head, 'plugins/p', dest);

    assert.equal(readFileSync(join(dest, 'skills', 's', 'SKILL.md'), 'utf8'), 'old\n');
    assert.equal(existsSync(join(dest, 'stale.txt')), false);
  });

  it('writes a file larger than the default output buffer', (t) => {
    const { root, repo } = setup(t);
    const big = 'x'.repeat(2 * 1024 * 1024);
    writeFileSync(join(repo, 'plugins', 'p', 'big.txt'), big);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '--quiet', '-m', 'big']);

    stageArm(repo, git(repo, ['rev-parse', 'HEAD']), 'plugins/p', join(root, 'arm'));

    assert.equal(readFileSync(join(root, 'arm', 'big.txt'), 'utf8'), big);
  });

  it('reads the folder from the repository root when given a subfolder of it', (t) => {
    const { root, repo, base } = setup(t);
    const sub = join(repo, 'plugins', 'p', 'skills');

    stageArm(sub, base, 'plugins/p', join(root, 'arm'));

    assert.equal(readFileSync(join(root, 'arm', 'plugin.json'), 'utf8'), '{"v":1}\n');
  });

  it('refuses a folder the commit does not have', (t) => {
    const { root, repo, base } = setup(t);

    assert.throws(() => stageArm(repo, base, 'plugins/q', join(root, 'arm')), { message: `${base} has no files under plugins/q` });
    assert.equal(existsSync(join(root, 'arm')), false);
  });
});

describe('prepareCheckout', { concurrency: true }, () => {
  it('checks out the head with the base and without later commits', (t) => {
    const { root, entry, remote, base, head } = setup(t);
    const dest = join(root, 'checkout');

    prepareCheckout(entry, dest, remote);

    assert.equal(git(dest, ['rev-parse', 'HEAD']), head);
    assert.equal(git(dest, ['diff', '--name-only', `${base}..HEAD`]), 'plugins/p/skills/s/SKILL.md');
    assert.equal(existsSync(join(dest, 'later.txt')), false);
    assert.equal(git(dest, ['rev-list', '--count', 'HEAD']), '2');
    assert.equal(changes(dest), '');
    assert.equal(existsSync(`${dest}.partial`), false);
  });

  it('creates missing parent folders and replaces a partial checkout', (t) => {
    const { root, entry, remote, head } = setup(t);
    const dest = join(root, 'repos', 'c1');
    const otherDest = join(root, 'checkout');
    mkdirSync(`${otherDest}.partial`);
    writeFileSync(join(`${otherDest}.partial`, 'stale.txt'), 'x');

    prepareCheckout(entry, dest, remote);
    prepareCheckout(entry, otherDest, remote);

    assert.equal(git(dest, ['rev-parse', 'HEAD']), head);
    assert.equal(existsSync(join(otherDest, 'stale.txt')), false);
  });

  it('runs the install command in the new checkout', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');

    prepareCheckout(
      { ...entry, install: 'git rev-parse HEAD > installed.txt && echo installed.txt > .git/info/exclude && echo changed > other.txt' },
      dest,
      remote,
    );

    assert.equal(readFileSync(join(dest, 'installed.txt'), 'utf8').trim(), entry.head);
    assert.equal(readFileSync(join(dest, 'other.txt'), 'utf8'), 'x\n');
    assert.equal(changes(dest), '');
  });

  it('runs the install without the variables it has no need for', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');
    process.env['EVAL_TEST_TOKEN'] = 'secret';
    t.after(() => delete process.env['EVAL_TEST_TOKEN']);

    prepareCheckout(
      { ...entry, install: `node -e "require('fs').writeFileSync('.git/token.txt', String(process.env.EVAL_TEST_TOKEN))"` },
      dest,
      remote,
    );

    assert.equal(readFileSync(join(dest, '.git', 'token.txt'), 'utf8'), 'undefined');
  });

  it('fails when the install leaves files that git does not ignore, leaving no checkout', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');

    assert.throws(() => prepareCheckout({ ...entry, install: 'echo x > stray.txt' }, dest, remote), {
      message: 'c1: "echo x > stray.txt" left files that git does not ignore:\n?? stray.txt',
    });
    assert.equal(existsSync(dest), false);
  });

  it('fails when the install command fails, leaving no checkout', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');

    assert.throws(() => prepareCheckout({ ...entry, install: 'exit 3' }, dest, remote), { message: 'c1: "exit 3" exited with 3' });
    assert.equal(existsSync(dest), false);
  });

  it('fails when the fetched history does not reach the base', (t) => {
    const { root, entry, remote } = setup(t);

    const base = entry.head.replace(/^./, (c) => (c === '0' ? '1' : '0'));

    assert.throws(() => prepareCheckout({ ...entry, base }, join(root, 'c'), remote), { message: new RegExp(`cat-file -e ${base}`) });
  });

  it('reuses a checkout at the head and refuses one elsewhere', (t) => {
    const { root, entry, remote, base } = setup(t);
    const dest = join(root, 'checkout');
    prepareCheckout(entry, dest, remote);
    writeFileSync(join(dest, 'marker'), '');

    prepareCheckout(entry, dest, 'file:///nowhere');

    assert.equal(existsSync(join(dest, 'marker')), true);
    git(dest, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', base]);
    assert.throws(() => prepareCheckout(entry, dest, remote), { message: `${dest} is at ${base}, not ${entry.head}` });
  });
});

describe('installEnv', () => {
  // prettier-ignore
  const kept = ['APPDATA', 'ComSpec', 'HOME', 'LANG', 'LOCALAPPDATA', 'Path', 'PATHEXT', 'ProgramData', 'SystemDrive', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'windir', 'FNM_DIR', 'fnm_multishell_path', 'HTTPS_PROXY', 'http_proxy', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];

  muirTestEach(kept)('keeps %s', (name) => {
    assert.deepEqual(installEnv({ [name]: 'v' }), { [name]: 'v' });
  });

  muirTestEach(['GH_TOKEN', 'ANTHROPIC_API_KEY', 'NPM_TOKEN', 'XFNM_DIR', 'npm_config__authToken'])('drops %s', (name) => {
    assert.deepEqual(installEnv({ [name]: 'v' }), {});
  });
});

describe('changeRecord', () => {
  it('holds the diff from the base to the head and the commits between', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');
    prepareCheckout(entry, dest, remote);

    const { diff, log } = changeRecord(dest, entry.base);

    assert.match(diff, /^diff --git a\/plugins\/p\/skills\/s\/SKILL\.md b\/plugins\/p\/skills\/s\/SKILL\.md\n[\s\S]*-old\n\+new\n$/);
    assert.match(log, /^commit [0-9a-f]{40}\n[\s\S]*\n {4}change\n$/);
    assert.equal(log.includes('    base\n'), false);
  });
});

describe('githubRemote', () => {
  it('is the HTTPS clone URL of the repository', () => {
    assert.equal(githubRemote('org/repo.js'), 'https://github.com/org/repo.js.git');
  });
});

describe('resetCheckout', () => {
  it('reverts edits and removes untracked files and the ignored files a run added, keeping those the install left', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');
    prepareCheckout({ ...entry, install: 'mkdir ignored && echo d > ignored/dep.js' }, dest, remote);
    writeFileSync(join(dest, 'other.txt'), 'edited\n');
    mkdirSync(join(dest, 'scratch'));
    writeFileSync(join(dest, 'scratch', 'notes.md'), 'n');
    writeFileSync(join(dest, 'built.log'), 'b');
    writeFileSync(join(dest, '.git', 'info', 'exclude'), '*.log\n');
    assert.equal(changes(dest), 'M other.txt\n?? scratch/\n!! built.log');

    resetCheckout(dest);

    assert.deepEqual(
      [changes(dest), readFileSync(join(dest, 'other.txt'), 'utf8'), existsSync(join(dest, 'ignored', 'dep.js')), existsSync(join(dest, 'built.log'))],
      ['', 'x\n', true, false],
    );
  });

  it('records the ignored files of a checkout prepared before the record existed', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');
    prepareCheckout(entry, dest, remote);
    mkdirSync(join(dest, 'ignored'));
    rmSync(join(dest, '.git', 'eval-ignored'));

    prepareCheckout(entry, dest, remote);

    assert.deepEqual([readFileSync(join(dest, '.git', 'eval-ignored'), 'utf8'), changes(dest)], ['ignored/\0', '']);
  });

  it('removes added paths by name, a wildcard name or a folder with files, keeping what the install left and what a reuse found', (t) => {
    const { root, entry, remote } = setup(t);
    const dest = join(root, 'checkout');
    const installed = { ...entry, install: 'echo *.log > .git/info/exclude && echo a > a.log' };
    prepareCheckout(installed, dest, remote);
    writeFileSync(join(dest, '[ab].log'), 'run');
    mkdirSync(join(dest, 'run.log'));
    writeFileSync(join(dest, 'run.log', 'f'), 'run');

    prepareCheckout(installed, dest, 'file:///nowhere');

    assert.equal(changes(dest), '!! [ab].log\n!! run.log/');

    resetCheckout(dest);

    assert.deepEqual([existsSync(join(dest, '[ab].log')), existsSync(join(dest, 'run.log')), existsSync(join(dest, 'a.log')), changes(dest)], [false, false, true, '']);
  });
});
