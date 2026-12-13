import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { refusal } from './judge-write-guard.ts';

const script = join(import.meta.dirname, 'judge-write-guard.ts');
const write = (path: unknown): unknown => ({ tool_name: 'Write', tool_input: { file_path: path, content: '{}' } });

describe('refusal', () => {
  muirTestEach(['C:/tmp/evals/low/judge/c1/verdicts.json', '/tmp/evals/default/judge/nx35143/verdicts.json'])('allows %s', (path) => {
    assert.equal(refusal(write(path)), null);
  });

  muirTestEach([
    'C:/tmp/evals/low/labels/c1.json',
    'C:/tmp/evals/low/judge/c1/R01.md',
    'C:/tmp/evals/low/judge/verdicts.json',
    'C:/tmp/evals/low/judges/c1/verdicts.json',
    'C:/tmp/evals/low/judge/c1/verdicts.json.bak',
    'D:/repo/tools/evals/eval.ts',
  ])('refuses %s', (path) => {
    assert.equal(refusal(write(path)), `eval-judge may write only judge/<case>/verdicts.json, not ${resolve(path)}`);
  });

  muirTestEach([[null], [{}], [{ tool_input: null }], [{ tool_input: {} }], [write(3)]])('refuses input with no file path: %j', (input) => {
    assert.equal(refusal(input), 'eval-judge may write only judge/<case>/verdicts.json, and this write names no file_path');
  });
});

describe('command line', () => {
  it('exits 2 with the reason on a refused write and 0 on an allowed one', () => {
    const run = (input: string) => spawnSync(process.execPath, [script], { input, encoding: 'utf8', windowsHide: true });
    const refused = run(JSON.stringify(write('D:/repo/x.ts')));
    const allowed = run(JSON.stringify(write('C:/e/low/judge/c1/verdicts.json')));
    const garbled = run('not json');

    assert.deepEqual(
      [refused.status, refused.stderr, allowed.status, allowed.stderr, garbled.status],
      [2, `eval-judge may write only judge/<case>/verdicts.json, not ${resolve('D:/repo/x.ts')}\n`, 0, '', 2],
    );
  });

  it('refuses a write when started through a linked folder', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'evals-guard-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const linked = join(root, 'evals');
    symlinkSync(import.meta.dirname, linked, 'junction');
    const refused = spawnSync(process.execPath, [join(linked, 'judge-write-guard.ts')], {
      input: JSON.stringify(write('D:/repo/x.ts')),
      encoding: 'utf8',
      windowsHide: true,
    });

    assert.equal(refused.status, 2);
  });

  it('does nothing when imported from code with no script path', () => {
    const code = `await import(${JSON.stringify(pathToFileURL(script).href)});`;
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', code], { input: '', encoding: 'utf8', windowsHide: true });

    assert.deepEqual([imported.status, imported.stderr], [0, '']);
  });
});
