import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // An unparsable line is undefined, which is not an assistant entry.
  }

  return undefined;
}

function contentBlocks(line: string): Record<string, unknown>[] {
  const entry = parseJson(line);

  if (!isRecord(entry) || entry['type'] !== 'assistant' || !isRecord(entry['message'])) {
    return [];
  }

  const content = entry['message']['content'];

  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/**
 * The report a subagent handed back: the longer of its SubagentHandback message and its last non-empty assistant
 * text, since a reviewer may write the report as text and hand back only a pointer to it.
 */
export function finalReport(jsonl: string): string | null {
  const blocks = jsonl.split('\n').flatMap(contentBlocks);
  const handback = blocks
    .filter((block) => block['name'] === 'SubagentHandback')
    .map((block) => (isRecord(block['input']) ? block['input']['message'] : undefined))
    .filter((message) => typeof message === 'string')
    .at(-1);
  const text = blocks
    .map((block) => block['text'])
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .at(-1);
  const candidates = [handback, text].filter((value) => typeof value === 'string');

  return candidates.reduce<string | null>((longest, value) => (longest === null || value.length > longest.length ? value : longest), null);
}

/** The `subagents` folder of a session, searched across every project folder, or null when none holds it. */
export function findSubagentsDir(projectsRoot: string, sessionId: string): string | null {
  return (
    readdirSync(projectsRoot)
      .map((project) => join(projectsRoot, project, sessionId, 'subagents'))
      .find((dir) => existsSync(dir)) ?? null
  );
}

export interface ReviewerReport {
  readonly agentType: string;
  readonly model: string | null;
  readonly report: string | null;
}

/** Each subagent whose type matches `agentType`, in file-name order, with its model and final report. */
export function reviewerReports(subagentsDir: string, agentType: RegExp): ReviewerReport[] {
  const names = readdirSync(subagentsDir).filter((name) => name.endsWith('.meta.json'));
  // Stryker disable next-line MethodExpression,CallExpression: on Linux, where CI mutates, libuv's scandir already returns names in strcmp order; on Windows the order test kills it.
  names.sort();

  return names.flatMap((name) => {
    const meta: unknown = JSON.parse(readFileSync(join(subagentsDir, name), 'utf8'));
    const type = isRecord(meta) ? meta['agentType'] : undefined;

    if (typeof type !== 'string' || !agentType.test(type)) {
      return [];
    }

    const model = isRecord(meta) && typeof meta['model'] === 'string' ? meta['model'] : null;
    const transcript = join(subagentsDir, `${name.slice(0, -'.meta.json'.length)}.jsonl`);
    const report = existsSync(transcript) ? finalReport(readFileSync(transcript, 'utf8')) : null;

    return [{ agentType: type, model, report }];
  });
}
