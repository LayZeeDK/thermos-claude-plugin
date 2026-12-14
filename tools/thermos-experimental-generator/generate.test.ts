import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { muirTestEach, muirTestFor } from '@muirjs/madrox-node-test';

import { FILES, OUT_DIRS, QUALITY_RUBRIC_PATH, type FileSpec, type Override } from './claude-overrides.ts';
import { OVERRIDES, ROOT, applyEdits, check, generate, parse, renderFrontmatter, sha256, write } from './generate.ts';

describe('parse', () => {
  it('returns the body lines after the frontmatter and its blank line, with CRLF normalized', () => {
    assert.deepEqual(parse('a.md', '---\r\nname: a\r\ndescription: an a\r\n---\r\n\r\n# A\r\ntext\r\n'), ['# A', 'text', '']);
  });

  it('ends the frontmatter at its first closing line', () => {
    assert.deepEqual(parse('a.md', '---\na: 1\n---\n\nA\n---\n\nB\n'), ['A', '---', '', 'B', '']);
  });

  muirTestEach(['# A\n', 'x\n---\na: 1\n---\n\nA\n', '---\na: 1\n---\nA\n'])('rejects %j', (text) => {
    assert.throws(() => parse('a.md', text), { message: 'a.md does not start with frontmatter and a blank line' });
  });
});

describe('sha256', () => {
  it('returns the hex digest', () => {
    assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('applyEdits', () => {
  const TEXT = 'one\ntwo $\nthree\n';
  const SECTION = sha256('one\ntwo $');

  muirTestEach([
    [[{ from: 'two', to: 'TWO $&' }], 'one\nTWO $& $\nthree\n'],
    [[{ from: 'e\nt', to: '' }], 'onwo $\nthree\n'],
    [[{ line: 'tw', to: ['2a', '2b'] }], 'one\n2a\n2b\nthree\n'],
    [[{ line: 'two', to: [] }], 'one\nthree\n'],
    [[{ after: 'one', insert: ['1a', '1b'] }], 'one\n1a\n1b\ntwo $\nthree\n'],
    [[{ section: 'one', until: 'three', sha256: SECTION, to: ['A', 'B', 'C'] }], 'A\nB\nC\nthree\n'],
    [[{ section: 'two', until: 'three', sha256: sha256('two $'), to: [] }], 'one\nthree\n'],
    [[{ section: 'two', until: 't', sha256: sha256('two $'), to: [] }], 'one\nthree\n'],
    [
      [
        { from: 'three', to: 'four' },
        { line: 'four', to: ['five'] },
        { after: 'five', insert: ['six'] },
      ],
      'one\ntwo $\nfive\nsix\n',
    ],
  ])('applies %j', (edits, expected) => {
    assert.equal(applyEdits('a.md', TEXT, edits), expected);
  });

  muirTestEach([
    [{ from: 'four', to: '' }, 'a.md: "four" occurs 0 times, not once'],
    [{ from: 't', to: '' }, 'a.md: "t" occurs 2 times, not once'],
    [{ line: 'four', to: [] }, 'a.md: 0 lines start with "four", not 1'],
    [{ after: 't', insert: [] }, 'a.md: 2 lines start with "t", not 1'],
    [{ section: 'four', until: 'three', sha256: SECTION, to: [] }, 'a.md: 0 lines start with "four", not 1'],
    [{ section: 'one', until: 'four', sha256: SECTION, to: [] }, 'a.md: 0 lines start with "four", not 1'],
    [{ section: 'two', until: 'one', sha256: SECTION, to: [] }, 'a.md: 0 lines start with "one", not 1'],
    [
      { section: 'one', until: 'three', sha256: sha256('one'), to: [] },
      `a.md: the section from "one" to "three" changed: sha256 ${SECTION}, the override expects ${sha256('one')}`,
    ],
  ])('rejects %j', (edit, message) => {
    assert.throws(() => applyEdits('a.md', TEXT, [edit]), { message });
  });
});

describe('the regrouped code-quality rubric (plan B4)', () => {
  const upstream = readFileSync(join(ROOT, 'plugins/thermos/skills/thermo-nuclear-code-quality-review/SKILL.md'), 'utf8');
  const generated = readFileSync(join(ROOT, QUALITY_RUBRIC_PATH), 'utf8');

  function between(text: string, start: string, end: string): string[] {
    const lines = text.replaceAll('\r\n', '\n').split('\n');
    const from = lines.findIndex((line) => line.startsWith(start));
    const to = lines.findIndex((line, index) => index > from && line.startsWith(end));
    assert.ok(from >= 0 && to > from, `${start} to ${end}`);

    return lines.slice(from, to);
  }

  function normalize(text: string): string {
    return text.replaceAll('**', '').replace(/\s+/g, ' ').toLowerCase();
  }

  // Headings and the lines that introduce a list ("For every meaningful change, ask:") became the rule labels.
  const items = [...between(upstream, '## Non-Negotiable', '## Review Tone'), ...between(upstream, '## Approval Bar', 'If those conditions')]
    .map((line) => line.trim().replace(/^(?:- |\d+\. )/, ''))
    .filter((line) => line !== '' && !line.startsWith('#') && !line.endsWith(':'))
    .map((line) => normalize(line).replace(/[.;]$/, ''));

  it('finds the upstream items', () => {
    assert.ok(items.length > 80, `${items.length} items`);
  });

  muirTestEach(items)('keeps %j', (item) => {
    assert.ok(normalize(generated).includes(item));
  });
});

describe('renderFrontmatter', () => {
  it('writes each key in order, strings and booleans as JSON and lists as unquoted items, then a blank line', () => {
    assert.equal(
      renderFrontmatter({ name: 'a', description: 'say "hi": now', hidden: false, skills: ['p:x', 'p:y'], color: 'red' }),
      '---\nname: "a"\ndescription: "say \\"hi\\": now"\nhidden: false\nskills:\n  - p:x\n  - p:y\ncolor: "red"\n---\n\n',
    );
  });
});

describe('generate', () => {
  const UPSTREAM = new Map([
    ['up/a.md', '---\nname: a\n---\n\none\ntwo\n'],
    ['up/b.md', '---\nname: b\n---\n\nthree\n'],
  ]);
  const FAKE_FILES: readonly FileSpec[] = [
    { path: 'out/a.md', frontmatter: { name: 'x' }, source: 'up/a.md', edits: [{ from: 'one', to: 'ONE' }] },
    { path: 'out/b.md', frontmatter: { name: 'y' }, source: 'up/b.md', edits: [] },
  ];

  function read(path: string): string {
    const text = UPSTREAM.get(path);

    if (text === undefined) {
      throw new Error(`no ${path}`);
    }

    return text;
  }

  it('writes each file with its frontmatter, its edits, then the overrides naming it, in order', () => {
    const overrides: readonly Override[] = [
      { path: 'out/a.md', edit: { from: 'ONE', to: 'first' }, evidence: 'e1' },
      { path: 'out/b.md', edit: { after: 'three', insert: ['four'] }, evidence: 'e2' },
      { path: 'out/a.md', edit: { from: 'first', to: 'second' }, evidence: 'e3' },
    ];

    assert.deepEqual(
      [...generate(read, FAKE_FILES, overrides)],
      [
        ['out/a.md', '---\nname: "x"\n---\n\nsecond\ntwo\n'],
        ['out/b.md', '---\nname: "y"\n---\n\nthree\nfour\n'],
      ],
    );
  });

  muirTestEach([
    [['out/c.md', 'out/d.md'], 'out/c.md, out/d.md'],
    [['out/c.md'], 'out/c.md'],
  ])('rejects overrides that name no generated file: %j', (unknownPaths, listed) => {
    const overrides: readonly Override[] = [
      ...unknownPaths.map((path) => ({ path, edit: { from: 'x', to: 'y' }, evidence: 'e' })),
      { path: 'out/a.md', edit: { from: 'ONE', to: 'y' }, evidence: 'e' },
    ];

    assert.throws(() => generate(read, FAKE_FILES, overrides), { message: `overrides name no generated file: ${listed}` });
  });

  it('names the upstream file an override no longer matches', () => {
    const overrides: readonly Override[] = [{ path: 'out/b.md', edit: { from: 'gone', to: 'y' }, evidence: 'e' }];

    assert.throws(() => generate(read, FAKE_FILES, overrides), { message: 'up/b.md: "gone" occurs 0 times, not once' });
  });

  it('generates one file per FILES entry with the default overrides', () => {
    const files = generate((path) => readFileSync(join(ROOT, path), 'utf8'));

    assert.deepEqual([...files.keys()], FILES.map((file) => file.path));
  });

  it('matches the committed files, with no extra files beside them', () => {
    assert.ok(isAbsolute(ROOT));
    assert.ok(existsSync(join(ROOT, 'plugins', 'thermos', 'skills')));
    assert.deepEqual(check(ROOT), []);
  });
});

describe('overrides', () => {
  muirTestFor(OVERRIDES.map((override, index) => ({ index, override })))(
    'override $index names its evidence',
    ({ override }) => {
      assert.match(override.evidence, /\S/);
    },
  );
});

const GENERATOR = join('tools', 'thermos-experimental-generator');
const PLUGIN = join('plugins', 'thermos-experimental');
const FIRST = FILES[0].path;

/**
 * Creates a throwaway repository, removed after the test, holding a copy of the upstream plugin, of this generator
 * with a module-type package.json, and of the plugin's hand-written files. A sibling link points at it through a
 * junction (Windows) or symlink.
 */
function setup(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'thermos-experimental-generator-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  const link = join(parent, 'link');
  cpSync(join(ROOT, 'plugins', 'thermos'), join(root, 'plugins', 'thermos'), { recursive: true });

  for (const file of ['generate.ts', 'claude-overrides.ts']) {
    cpSync(join(import.meta.dirname, file), join(root, GENERATOR, file));
  }

  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ type: 'module' })}\n`);
  mkdirSync(join(root, PLUGIN, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, PLUGIN, '.claude-plugin', 'plugin.json'), '{}\n');
  writeFileSync(join(root, PLUGIN, 'README.md'), '# Hand-written\n');
  symlinkSync(root, link, 'junction');

  return { root, link, script: join(root, GENERATOR, 'generate.ts') };
}

/** Writes `content` to `path` under `root`, creating its directory. */
function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

describe('write and check', () => {
  it('reports every generated file as missing before the first write', (t) => {
    const { root } = setup(t);

    assert.deepEqual(
      check(root),
      FILES.map((file) => `missing: ${file.path}`),
    );
  });

  it('writes the generated files, replaces stale ones, and leaves the hand-written files alone', (t) => {
    const { root } = setup(t);
    put(root, join(PLUGIN, 'skills', 'removed', 'SKILL.md'), 'stale\n');
    put(root, join(PLUGIN, 'agents', 'removed.md'), 'stale\n');

    write(root);

    for (const [path, content] of generate((p) => readFileSync(join(root, p), 'utf8'))) {
      assert.equal(readFileSync(join(root, path), 'utf8'), content);
    }

    assert.ok(!existsSync(join(root, PLUGIN, 'skills', 'removed')));
    assert.ok(!existsSync(join(root, PLUGIN, 'agents', 'removed.md')));
    assert.equal(readFileSync(join(root, PLUGIN, 'README.md'), 'utf8'), '# Hand-written\n');
    assert.deepEqual(check(root), []);
  });

  it('accepts committed files with CRLF line endings and ignores empty directories', (t) => {
    const { root } = setup(t);
    write(root);
    put(root, FIRST, readFileSync(join(root, FIRST), 'utf8').replaceAll('\n', '\r\n'));

    for (const dir of OUT_DIRS) {
      mkdirSync(join(root, dir, 'empty', 'nested'), { recursive: true });
    }

    assert.deepEqual(check(root), []);
  });

  it('names changed, missing and extra files', (t) => {
    const { root } = setup(t);
    write(root);
    put(root, FIRST, 'changed\n');
    rmSync(join(root, FILES[1].path));
    put(root, join(PLUGIN, 'skills', 'old', 'deep', 'SKILL.md'), 'extra\n');
    put(root, join(PLUGIN, 'agents', 'old.md'), 'extra\n');

    assert.deepEqual(check(root), [
      `differs: ${FIRST}`,
      `missing: ${FILES[1].path}`,
      `extra: ${join(PLUGIN, 'skills', 'old', 'deep', 'SKILL.md')}`,
      `extra: ${join(PLUGIN, 'agents', 'old.md')}`,
    ]);
  });
});

describe('command line', () => {
  /** Runs a script with Node.js from the temporary directory, outside the repository. */
  function runNode(scriptPath: string, ...args: string[]) {
    return spawnSync(process.execPath, [scriptPath, ...args], { cwd: tmpdir(), encoding: 'utf8', windowsHide: true });
  }

  muirTestFor([
    { started: 'directly', path: ({ script }: ReturnType<typeof setup>) => script },
    {
      started: 'through a junction or symlink',
      path: ({ root, link, script }: ReturnType<typeof setup>) => join(link, relative(root, script)),
    },
  ])('generates into the repository it sits in, then --check passes, started $started', ({ path }, t) => {
    const repository = setup(t);

    const generated = runNode(path(repository));
    const checked = runNode(path(repository), '--check');

    assert.deepEqual([generated.status, generated.stdout, generated.stderr], [0, '', '']);
    assert.deepEqual([checked.status, checked.stdout, checked.stderr], [0, '', '']);
    assert.deepEqual(check(repository.root), []);
  });

  it('--check names each difference, writes nothing, and exits 1', (t) => {
    const { root, script } = setup(t);
    runNode(script);
    put(root, FIRST, 'changed\n');

    const result = runNode(script, '--check');

    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `differs: ${FIRST}\n`]);
    assert.equal(readFileSync(join(root, FIRST), 'utf8'), 'changed\n');
  });

  it('exits non-zero with the error on stderr and keeps the generated directories when an edit does not apply', (t) => {
    const { root, script } = setup(t);
    const sentinels = OUT_DIRS.map((dir) => join(dir, 'sentinel.md'));

    for (const sentinel of sentinels) {
      put(root, sentinel, 'kept\n');
    }

    const source = FILES[0].source;
    put(root, source, readFileSync(join(root, source), 'utf8').replaceAll('thermos:thermo-nuclear-reviewer', 'renamed'));

    const result = runNode(script);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /"subagent_type: \\"thermos:thermo-nuclear-reviewer\\"" occurs 0 times, not once/);
    assert.deepEqual(
      sentinels.map((sentinel) => readFileSync(join(root, sentinel), 'utf8')),
      sentinels.map(() => 'kept\n'),
    );
  });

  it('does nothing when another script imports it', (t) => {
    const { root, script } = setup(t);
    const importer = join(root, 'importer.ts');
    writeFileSync(importer, `await import(${JSON.stringify(pathToFileURL(script).href)});\n`);

    const result = runNode(importer, '--check');

    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.ok(!existsSync(join(root, OUT_DIRS[0])));
  });

  it('does nothing when code with no script path imports it', (t) => {
    const { root, script } = setup(t);
    const code = `await import(${JSON.stringify(pathToFileURL(script).href)});`;

    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: tmpdir(), encoding: 'utf8', windowsHide: true });

    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.ok(!existsSync(join(root, OUT_DIRS[0])));
  });
});
