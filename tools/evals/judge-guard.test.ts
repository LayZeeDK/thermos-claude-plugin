import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { fileBindings, refusal, type Bindings } from './judge-guard.ts';

const script = join(import.meta.dirname, 'judge-guard.ts');

/** An eval root with two cases judged in round low, an earlier round's verdicts for c1, labels, a run folder and checkouts. */
function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evals-guard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [
    'low/judge/c1/brief.md',
    'low/judge/c1/R01.md',
    'low/judge/c2/brief.md',
    'low/labels/c1.json',
    'low/c1/thermos/opus/run-1/reports.md',
    'default/judge/c1/verdicts.json',
    'repos/c1/src/a.ts',
    'repos/c2/x.ts',
    'brief.md',
  ];

  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), '');
  }

  const bound = new Map<string, string>();
  const bindings: Bindings = { get: (agent) => bound.get(agent), set: (agent, dir) => void bound.set(agent, dir) };
  const at = (path: string) => join(root, path);
  const call = (tool: string, toolInput: object, agent = 'agent-1', cwd: string = root) =>
    refusal({ agent_id: agent, tool_name: tool, tool_input: toolInput, cwd }, bindings);
  const bind = () => call('Read', { file_path: at('low/judge/c1/brief.md') });

  return { root, at, bound, call, bind };
}

const readOnly = (key: string, path: string) => `eval-judge may read only judge/${key} folders and the checkout repos/${key}, not ${path}`;
const briefFirst = (path: string) => `eval-judge: read your brief, judge/<case>/brief.md, before anything else, not ${path}`;

describe('refusal', () => {
  muirTestEach([[null], [{}], [{ agent_id: '' }], [{ agent_id: 3 }], [{ agent_id: '../a' }], [{ agent_id: 'a/..' }]])(
    'refuses a call with no usable agent id: %j',
    (input) => {
      assert.equal(refusal(input, { get: () => undefined, set: () => undefined }), 'eval-judge: this call carries no agent id, so its case is unknown');
    },
  );

  it('names the tool when the call has no path it may use', (t) => {
    const { call } = setup(t);

    assert.deepEqual(
      [call('Read', {}), call('Write', { file_path: '' }), call('Glob', {}), call('Bash', { command: 'ls' }), refusal({ agent_id: 'a' }, { get: () => undefined, set: () => undefined })],
      [
        'eval-judge: Read call names no path it may use',
        'eval-judge: Write call names no path it may use',
        'eval-judge: Glob call names no path it may use',
        'eval-judge: Bash call names no path it may use',
        'eval-judge:  call names no path it may use',
      ],
    );
  });

  it('binds the judge to the case of the first brief it reads', (t) => {
    const { at, bound, bind } = setup(t);

    assert.deepEqual([bind(), [...bound]], [null, [['agent-1', at('low/judge/c1')]]]);
  });

  it('refuses everything but a judge brief before the judge is bound', (t) => {
    const { at, bound, call } = setup(t);

    assert.deepEqual(
      [
        call('Read', { file_path: at('low/judge/c1/R01.md') }),
        call('Read', { file_path: at('brief.md') }),
        call('Grep', { pattern: 'x', path: at('low/judge/c1/brief.md') }),
        call('Write', { file_path: at('low/judge/c1/verdicts.json') }),
      ],
      [
        briefFirst(at('low/judge/c1/R01.md')),
        briefFirst(at('brief.md')),
        briefFirst(at('low/judge/c1/brief.md')),
        briefFirst(at('low/judge/c1/verdicts.json')),
      ],
    );
    assert.equal(bound.size, 0);
  });

  it('lets a bound judge read its case and nothing else', (t) => {
    const { at, root, call, bind } = setup(t);
    bind();

    assert.deepEqual(
      [
        call('Read', { file_path: at('low/judge/c1/R01.md') }),
        call('Read', { file_path: at('default/judge/c1/verdicts.json') }),
        call('Read', { file_path: 'src/a.ts' }, 'agent-1', at('repos/c1')),
        call('Grep', { pattern: 'x', path: at('repos/c1') }),
        call('Grep', { pattern: 'x' }, 'agent-1', at('low/judge/c1')),
        call('Glob', { pattern: `${at('low/judge/c1')}/R*.md` }),
        call('Glob', { pattern: `${at('low/judge/c1')}/*` }),
        call('Glob', { pattern: at('repos/c1') }),
        call('Glob', { pattern: '**/*.md', path: at('low/judge/c1') }),
      ],
      [null, null, null, null, null, null, null, null, null],
    );
    assert.deepEqual(
      [
        call('Read', { file_path: at('low/labels/c1.json') }),
        call('Read', { file_path: at('low/c1/thermos/opus/run-1/reports.md') }),
        call('Read', { file_path: at('low/judge/c2/brief.md') }),
        call('Read', { file_path: at('repos/c2/x.ts') }),
        call('Grep', { pattern: 'x', path: root }),
        call('Grep', { pattern: 'x' }, 'agent-1', root),
        call('Glob', { pattern: `${root}/**/*.json` }),
        call('Glob', { pattern: '../../labels/*', path: at('low/judge/c1') }),
        call('Glob', { pattern: at('low/judge') }),
      ],
      [
        readOnly('c1', at('low/labels/c1.json')),
        readOnly('c1', at('low/c1/thermos/opus/run-1/reports.md')),
        readOnly('c1', at('low/judge/c2/brief.md')),
        readOnly('c1', at('repos/c2/x.ts')),
        readOnly('c1', root),
        readOnly('c1', root),
        readOnly('c1', root),
        readOnly('c1', at('low/labels')),
        readOnly('c1', at('low/judge')),
      ],
    );
  });

  it('lets a bound judge write only its own verdicts', (t) => {
    const { at, call, bind } = setup(t);
    bind();
    const own = at('low/judge/c1/verdicts.json');

    assert.deepEqual(
      [
        call('Write', { file_path: own }),
        call('Write', { file_path: at('low/judge/c2/verdicts.json') }),
        call('Write', { file_path: at('default/judge/c1/verdicts.json') }),
        call('Write', { file_path: at('nope/x/verdicts.json') }),
      ],
      [
        null,
        `eval-judge may write only ${own}, not ${at('low/judge/c2/verdicts.json')}`,
        `eval-judge may write only ${own}, not ${at('default/judge/c1/verdicts.json')}`,
        `eval-judge may write only ${own}, not ${at('nope/x/verdicts.json')}`,
      ],
    );
  });

  it('follows links, so a link in the checkout cannot lead to the labels and a linked root still finds the verdicts', (t) => {
    const { at, root, call, bind } = setup(t);
    symlinkSync(at('low/labels'), at('repos/c1/labels'), 'junction');
    const linkedRoot = `${root}-link`;
    symlinkSync(root, linkedRoot, 'junction');
    t.after(() => rmSync(linkedRoot, { recursive: true, force: true }));
    bind();

    assert.deepEqual(
      [call('Read', { file_path: at('repos/c1/labels/c1.json') }), call('Write', { file_path: join(linkedRoot, 'low/judge/c1/verdicts.json') })],
      [readOnly('c1', at('low/labels/c1.json')), null],
    );
  });

  it('keeps each judge to its own case', (t) => {
    const { at, call, bind } = setup(t);
    bind();

    assert.deepEqual(
      [call('Read', { file_path: at('low/judge/c2/brief.md') }, 'agent-2'), call('Read', { file_path: at('low/judge/c1/R01.md') }, 'agent-2')],
      [null, readOnly('c2', at('low/judge/c1/R01.md'))],
    );
  });

  it('reads a relative path against the process folder when the call names no folder', (t) => {
    const { bind } = setup(t);
    bind();
    const full = realpathSync.native(process.cwd());

    assert.equal(
      refusal({ agent_id: 'agent-9', tool_name: 'Grep', tool_input: { pattern: 'x' } }, { get: () => join(full, 'judge', 'c1'), set: () => undefined }),
      readOnly('c1', full),
    );
  });
});

describe('fileBindings', () => {
  it('keeps one binding per agent in a folder it creates', (t) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'evals-bindings-')), 'nested');
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    const bindings = fileBindings(dir);
    const before = bindings.get('a');
    bindings.set('a', 'C:/e/low/judge/c1');

    assert.deepEqual([before, bindings.get('a'), bindings.get('b')], [undefined, 'C:/e/low/judge/c1', undefined]);
  });
});

describe('command line', () => {
  const run = (input: string, file = script) => spawnSync(process.execPath, [file], { input, encoding: 'utf8', windowsHide: true });

  it('binds on the brief, exits 0 on an allowed call and 2 with the reason on a refused one', (t) => {
    const { at } = setup(t);
    const agent = `test-${randomUUID()}`;
    t.after(() => rmSync(join(tmpdir(), 'thermos-eval-judges', agent), { force: true }));
    const input = (tool: string, toolInput: object) => JSON.stringify({ agent_id: agent, tool_name: tool, tool_input: toolInput, cwd: at('') });
    const brief = run(input('Read', { file_path: at('low/judge/c1/brief.md') }));
    const refused = run(input('Read', { file_path: at('low/labels/c1.json') }));
    const garbled = run('not json');

    assert.deepEqual(
      [brief.status, brief.stderr, refused.status, refused.stderr, garbled.status],
      [0, '', 2, `${readOnly('c1', at('low/labels/c1.json'))}\n`, 2],
    );
  });

  it('refuses a call when started through a linked folder', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'evals-guard-link-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const linked = join(root, 'evals');
    symlinkSync(import.meta.dirname, linked, 'junction');

    assert.equal(run(JSON.stringify({ agent_id: `test-${randomUUID()}`, tool_name: 'Read', tool_input: { file_path: resolve('x.ts') } }), join(linked, 'judge-guard.ts')).status, 2);
  });

  it('does nothing when imported from code with no script path', () => {
    const code = `await import(${JSON.stringify(pathToFileURL(script).href)});`;
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', code], { input: '', encoding: 'utf8', windowsHide: true });

    assert.deepEqual([imported.status, imported.stderr], [0, '']);
  });
});
