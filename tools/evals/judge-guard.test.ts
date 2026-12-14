import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { fileBindings, parseCall, refusal, type Bindings } from './judge-guard.ts';

const script = join(import.meta.dirname, 'judge-guard.ts');
const noBindings: Bindings = { get: () => undefined, set: () => undefined };

/**
 * An eval root as `blind` leaves it: two cases judged in round low, each with the allowed.txt `blind` writes, an
 * earlier judging's verdicts for c1, labels, a run folder and checkouts.
 */
function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evals-guard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (path: string) => join(root, path);
  const files: Record<string, string> = {
    'low/judge/c1/brief.md': '',
    'low/judge/c1/R01.md': '',
    'low/judge/c1/allowed.txt': `${at('low/judge/c1')}\n${at('repos/c1')}\n${at('default/judge/c1/verdicts.json')}\n`,
    'low/judge/c2/brief.md': '',
    'low/judge/c2/allowed.txt': `${at('low/judge/c2')}\n${at('repos/c2')}\n`,
    'low/judge/c3/brief.md': '',
    'low/labels/c1.json': '',
    'low/c1/thermos/opus/run-1/reports.md': '',
    'default/judge/c1/verdicts.json': '',
    'default/judge/c1/R01.md': '',
    'repos/c1/src/a.ts': '',
    'repos/c1x/a.ts': '',
    'repos/c2/x.ts': '',
    'brief.md': '',
  };

  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(at(file)), { recursive: true });
    writeFileSync(at(file), content);
  }

  const bound = new Map<string, string>();
  const bindings: Bindings = { get: (agent) => bound.get(agent), set: (agent, dir) => void bound.set(agent, dir) };
  const call = (tool: string, toolInput: object, agent = 'agent-1', cwd: string = root) =>
    refusal({ agent_id: agent, tool_name: tool, tool_input: toolInput, cwd }, bindings);
  const bind = () => call('Read', { file_path: at('low/judge/c1/brief.md') });
  const readOnly = (path: string, judge = 'low/judge/c1') => `eval-judge may read only the paths in ${at(`${judge}/allowed.txt`)}, not ${path}`;

  return { root, at, bound, call, bind, readOnly };
}

const briefFirst = (path: string) => `eval-judge: read your brief, judge/<case>/brief.md, before anything else, not ${path}`;

describe('parseCall', () => {
  muirTestEach([[null], [{}], [{ agent_id: '' }], [{ agent_id: 3 }], [{ agent_id: '../a' }], [{ agent_id: 'a/..' }]])(
    'refuses a call with no usable agent id: %j',
    (input) => {
      assert.equal(parseCall(input), 'eval-judge: this call carries no agent id, so its case is unknown');
    },
  );

  muirTestEach([
    ['Read', {}, 'eval-judge: Read call names no path it may use'],
    ['Write', { file_path: '' }, 'eval-judge: Write call names no path it may use'],
    ['Glob', {}, 'eval-judge: Glob call names no path it may use'],
    ['Bash', { command: 'ls' }, 'eval-judge: Bash call names no path it may use'],
    ['Bash', { pattern: '*', path: 'src' }, 'eval-judge: Bash call names no path it may use'],
    [undefined, {}, 'eval-judge:  call names no path it may use'],
  ])('refuses a %s call that names no path it may use', (tool, toolInput, reason) => {
    assert.equal(parseCall({ agent_id: 'a-1', tool_name: tool, tool_input: toolInput }), reason);
  });

  muirTestEach([
    ['Read', { file_path: 'x/a.ts' }, resolve('/w', 'x/a.ts')],
    ['Write', { file_path: '/v/verdicts.json' }, resolve('/v/verdicts.json')],
    ['Grep', { pattern: 'x', path: 'src' }, resolve('/w', 'src')],
    ['Grep', { pattern: 'x' }, resolve('/w')],
    ['Glob', { pattern: 'src/R*.md' }, resolve('/w', 'src')],
    ['Glob', { pattern: 'src/*' }, resolve('/w', 'src')],
    ['Glob', { pattern: 'src/*/a.ts' }, resolve('/w', 'src')],
    ['Glob', { pattern: 'src/a.ts', path: 'p' }, resolve('/w', 'p', 'src/a.ts')],
    ['Glob', { pattern: '../../labels/*', path: 'p/q' }, resolve('/w', 'labels')],
  ])('reads the path of a %s call with %j', (tool, toolInput, path) => {
    assert.deepEqual(parseCall({ agent_id: 'a-1', tool_name: tool, tool_input: toolInput, cwd: '/w' }), { agent: 'a-1', tool, path });
  });

  it('resolves against the process folder when the call names none', () => {
    assert.deepEqual(parseCall({ agent_id: 'a-1', tool_name: 'Grep', tool_input: { pattern: 'x' } }), { agent: 'a-1', tool: 'Grep', path: process.cwd() });
  });
});

describe('refusal', () => {
  it('passes on the parse refusal', () => {
    assert.equal(refusal(null, noBindings), 'eval-judge: this call carries no agent id, so its case is unknown');
  });

  it('binds the judge to the case of the first brief it reads', (t) => {
    const { at, bound, bind } = setup(t);

    assert.deepEqual([bind(), [...bound]], [null, [['agent-1', at('low/judge/c1')]]]);
  });

  it('refuses everything but a judge brief with its allowed paths before the judge is bound', (t) => {
    const { at, bound, call } = setup(t);

    assert.deepEqual(
      [
        call('Read', { file_path: at('low/judge/c1/R01.md') }),
        call('Read', { file_path: at('brief.md') }),
        call('Grep', { pattern: 'x', path: at('low/judge/c1/brief.md') }),
        call('Write', { file_path: at('low/judge/c1/verdicts.json') }),
        call('Read', { file_path: at('low/judge/c3/brief.md') }),
      ],
      [
        briefFirst(at('low/judge/c1/R01.md')),
        briefFirst(at('brief.md')),
        briefFirst(at('low/judge/c1/brief.md')),
        briefFirst(at('low/judge/c1/verdicts.json')),
        `eval-judge: ${at('low/judge/c3')} has no allowed.txt; run eval.ts blind again`,
      ],
    );
    assert.equal(bound.size, 0);
  });

  it('lets a bound judge read the paths in its allowed.txt and nothing else', (t) => {
    const { at, root, call, bind, readOnly } = setup(t);
    bind();

    assert.deepEqual(
      [
        call('Read', { file_path: at('low/judge/c1/R01.md') }),
        call('Read', { file_path: at('default/judge/c1/verdicts.json') }),
        call('Read', { file_path: 'src/a.ts' }, 'agent-1', at('repos/c1')),
        call('Grep', { pattern: 'x', path: at('repos/c1') }),
        call('Glob', { pattern: `${at('low/judge/c1')}/R*.md` }),
      ],
      [null, null, null, null, null],
    );
    assert.deepEqual(
      [
        call('Read', { file_path: at('low/labels/c1.json') }),
        call('Read', { file_path: at('low/c1/thermos/opus/run-1/reports.md') }),
        call('Read', { file_path: at('low/judge/c2/brief.md') }),
        call('Read', { file_path: at('default/judge/c1/R01.md') }),
        call('Read', { file_path: at('repos/c1x/a.ts') }),
        call('Grep', { pattern: 'x', path: root }),
        call('Glob', { pattern: '../../labels/*', path: at('low/judge/c1') }),
        call('Read', { file_path: join(process.cwd(), 'package.json') }),
      ],
      [
        readOnly(at('low/labels/c1.json')),
        readOnly(at('low/c1/thermos/opus/run-1/reports.md')),
        readOnly(at('low/judge/c2/brief.md')),
        readOnly(at('default/judge/c1/R01.md')),
        readOnly(at('repos/c1x/a.ts')),
        readOnly(root),
        readOnly(at('low/labels')),
        readOnly(realpathSync.native(join(process.cwd(), 'package.json'))),
      ],
    );
  });

  it('refuses every read once the allowed.txt of a bound judge is gone', (t) => {
    const { at, call, bind, readOnly } = setup(t);
    bind();
    rmSync(at('low/judge/c1/allowed.txt'));

    assert.equal(call('Read', { file_path: at('low/judge/c1/R01.md') }), readOnly(at('low/judge/c1/R01.md')));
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
    const { at, root, call, bind, readOnly } = setup(t);
    symlinkSync(at('low/labels'), at('repos/c1/labels'), 'junction');
    const linkedRoot = `${root}-link`;
    symlinkSync(root, linkedRoot, 'junction');
    t.after(() => rmSync(linkedRoot, { recursive: true, force: true }));
    bind();

    assert.deepEqual(
      [call('Read', { file_path: at('repos/c1/labels/c1.json') }), call('Write', { file_path: join(linkedRoot, 'low/judge/c1/verdicts.json') })],
      [readOnly(at('low/labels/c1.json')), null],
    );
  });

  it('keeps each judge to its own case', (t) => {
    const { at, call, bind, readOnly } = setup(t);
    bind();

    assert.deepEqual(
      [call('Read', { file_path: at('low/judge/c2/brief.md') }, 'agent-2'), call('Read', { file_path: at('low/judge/c1/R01.md') }, 'agent-2')],
      [null, readOnly(at('low/judge/c1/R01.md'), 'low/judge/c2')],
    );
  });
});

describe('fileBindings', () => {
  it('keeps one binding per agent in a folder it creates', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'evals-bindings-'));
    const dir = join(root, 'nested', 'twice');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bindings = fileBindings(dir);
    const before = bindings.get('a');
    bindings.set('a', 'C:/e/low/judge/c1');

    assert.deepEqual([before, bindings.get('a'), bindings.get('b')], [undefined, 'C:/e/low/judge/c1', undefined]);
  });
});

describe('command line', () => {
  const run = (input: string, file = script) => spawnSync(process.execPath, [file], { input, encoding: 'utf8', windowsHide: true });

  it('binds on the brief, exits 0 on an allowed call and 2 with the reason on a refused one', (t) => {
    const { at, readOnly } = setup(t);
    const agent = `test-${randomUUID()}`;
    t.after(() => rmSync(join(tmpdir(), 'thermos-eval-judges', agent), { force: true }));
    const input = (tool: string, toolInput: object) => JSON.stringify({ agent_id: agent, tool_name: tool, tool_input: toolInput, cwd: at('') });
    const brief = run(input('Read', { file_path: at('low/judge/c1/brief.md') }));
    const refused = run(input('Read', { file_path: at('low/labels/c1.json') }));
    const garbled = run('not json');

    assert.deepEqual(
      [brief.status, brief.stderr, readFileSync(join(tmpdir(), 'thermos-eval-judges', agent), 'utf8'), refused.status, refused.stderr, garbled.status],
      [0, '', at('low/judge/c1'), 2, `${readOnly(at('low/labels/c1.json'))}\n`, 2],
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
