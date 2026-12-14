import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { muirTestEach } from '@muirjs/madrox-node-test';

import { finalReport, findSubagentsDir, reviewerReports } from './transcript.ts';

function assistant(...content: unknown[]): string {
  return JSON.stringify({ type: 'assistant', message: { content } });
}

function text(value: string): unknown {
  return { type: 'text', text: value };
}

function handback(message: unknown): unknown {
  return { type: 'tool_use', name: 'SubagentHandback', input: { message } };
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'evals-transcript-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  return { root };
}

describe('finalReport', () => {
  muirTestEach([
    ['', null],
    [assistant(text('first'), text('  ')), 'first'],
    [[assistant(text('first')), assistant(text('second'))].join('\n'), 'second'],
    [[assistant(handback('a long handback')), assistant(text('short'))].join('\n'), 'a long handback'],
    [[assistant(handback('pointer')), assistant(text('the full report text'))].join('\n'), 'the full report text'],
    [[assistant(handback('one')), assistant(handback('two!'))].join('\n'), 'two!'],
    [assistant(handback('same'), text('same')), 'same'],
    [assistant(handback('abc'), text('xyz')), 'abc'],
    [assistant(handback('first'), handback(7)), 'first'],
    [assistant(null, text('after a null block')), 'after a null block'],
    [assistant(handback(7), { type: 'tool_use', name: 'Other', input: { message: 'not a report' } }, { type: 'tool_use', name: 'SubagentHandback' }), null],
    [JSON.stringify({ type: 'user', message: { content: [text('user text')] } }), null],
    [JSON.stringify({ type: 'assistant', message: { content: 'plain' } }), null],
    [JSON.stringify({ type: 'assistant' }), null],
    [JSON.stringify([1]), null],
    [`{not json\n${assistant(text('after a bad line'), 'stray', { type: 'text', text: 3 })}`, 'after a bad line'],
  ])('%j -> %j', (jsonl, expected) => {
    assert.equal(finalReport(jsonl), expected);
  });
});

describe('findSubagentsDir', () => {
  it('finds the session in any project folder', (t) => {
    const { root } = setup(t);
    mkdirSync(join(root, 'a', 'other', 'subagents'), { recursive: true });
    mkdirSync(join(root, 'b', 's1', 'subagents'), { recursive: true });
    mkdirSync(join(root, 'c', 's2'), { recursive: true });

    assert.equal(findSubagentsDir(root, 's1'), join(root, 'b', 's1', 'subagents'));
    assert.equal(findSubagentsDir(root, 's2'), null);
  });
});

describe('reviewerReports', () => {
  it('returns matching subagents in file order with model and report', (t) => {
    const { root } = setup(t);
    const write = (name: string, meta: unknown, jsonl?: string): void => {
      writeFileSync(join(root, `${name}.meta.json`), JSON.stringify(meta));

      if (jsonl !== undefined) {
        writeFileSync(join(root, `${name}.jsonl`), jsonl);
      }
    };
    // Code-unit order puts agent-B first; Windows lists the folder case-insensitively, with agent-a first.
    write('agent-B', { agentType: 'thermos:thermo-nuclear-reviewer', model: 'claude-opus-5-5' }, assistant(text('bugs')));
    write('agent-a', { agentType: 'thermos:thermo-nuclear-code-quality-reviewer' }, assistant(text('quality')));
    write('agent-c', { agentType: 'Explore', model: 'claude-haiku-5-5' }, assistant(text('search')));
    write('agent-d', { agentType: 'thermos:thermo-nuclear-reviewer', model: 7 });
    write('agent-e', ['not', 'an', 'object']);
    write('agent-f', { agentType: 3 });
    writeFileSync(join(root, 'agent-g.jsonl'), assistant(text('no meta')));
    writeFileSync(join(root, 'agent-h.json'), JSON.stringify({ agentType: 'thermos:thermo-nuclear-reviewer' }));

    assert.deepEqual(reviewerReports(root, /thermo-nuclear/), [
      { agentType: 'thermos:thermo-nuclear-reviewer', model: 'claude-opus-5-5', report: 'bugs' },
      { agentType: 'thermos:thermo-nuclear-code-quality-reviewer', model: null, report: 'quality' },
      { agentType: 'thermos:thermo-nuclear-reviewer', model: null, report: null },
    ]);
  });

  it('orders the subagents by code unit whatever order the folder lists them in', (t) => {
    const { root } = setup(t);
    // Eight names, so a file system that lists them unsorted (Linux) almost never lists them in this order by chance.
    const names = ['agent-z', 'agent-B', 'agent-y', 'agent-A', 'agent-x', 'agent-D', 'agent-w', 'agent-C'];

    for (const name of names) {
      writeFileSync(join(root, `${name}.meta.json`), JSON.stringify({ agentType: name }));
    }

    assert.deepEqual(
      reviewerReports(root, /agent/).map((report) => report.agentType),
      ['agent-A', 'agent-B', 'agent-C', 'agent-D', 'agent-w', 'agent-x', 'agent-y', 'agent-z'],
    );
  });
});
