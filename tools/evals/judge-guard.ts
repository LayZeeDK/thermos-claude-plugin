// PreToolUse hook of the eval-judge agent, on Read, Grep, Glob and Write. A judge is bound to the case of the first
// brief it reads. From then on it may read only that case's judge folders (its own, and the same case's in an earlier
// round) and the case's checkout, and write only its own verdicts.json, so text in the reviews or the checkout cannot
// have it read the labels or the arms' run folders, or change the harness, the labels or another case's verdicts.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Each judge's bound judge folder, by the agent id Claude Code gives its tool calls. */
export interface Bindings {
  get(agent: string): string | undefined;
  set(agent: string, judgeDir: string): void;
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The path with its links resolved as far as it exists, so a link cannot lead a read out of the allowed folders. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return join(realpathSync.native(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

/** The folder a Glob pattern starts from: the pattern up to its first wildcard, cut back to a whole folder name. */
function globBase(pattern: string): string {
  const wildcard = pattern.search(/[*?[{]/);

  return wildcard === -1 ? pattern : dirname(`${pattern.slice(0, wildcard)}x`);
}

/** Which path the call touches, or undefined when the input names none. */
function target(tool: string, toolInput: unknown, cwd: string): string | undefined {
  const path = text(field(toolInput, 'path'));

  if (tool === 'Read' || tool === 'Write') {
    const file = text(field(toolInput, 'file_path'));

    return file === undefined ? undefined : resolve(cwd, file);
  }

  if (tool === 'Grep') {
    return resolve(cwd, path ?? '.');
  }

  if (tool === 'Glob') {
    const pattern = text(field(toolInput, 'pattern'));

    return pattern === undefined ? undefined : resolve(cwd, path ?? '.', globBase(pattern));
  }

  return undefined;
}

/** True when the path lies in `<parent>/<key>` for a folder named `parent` anywhere along it. */
function under(path: string, parent: string, key: string): boolean {
  const segments = path.split(/[\\/]/);

  return segments.some((segment, index) => segment === parent && segments[index + 1] === key);
}

/** Why the call is refused, or null when it may go ahead; binds the judge to its case on the read of its brief. */
export function refusal(input: unknown, bindings: Bindings): string | null {
  const agent = text(field(input, 'agent_id'));
  const tool = text(field(input, 'tool_name')) ?? '';
  const cwd = text(field(input, 'cwd')) ?? process.cwd();

  if (agent === undefined || !/^[\w-]+$/.test(agent)) {
    return 'eval-judge: this call carries no agent id, so its case is unknown';
  }

  const touched = target(tool, field(input, 'tool_input'), cwd);

  if (touched === undefined) {
    return `eval-judge: ${tool} call names no path it may use`;
  }

  const full = canonical(touched);
  const bound = bindings.get(agent);

  if (bound === undefined) {
    if (tool === 'Read' && basename(full) === 'brief.md' && basename(dirname(dirname(full))) === 'judge') {
      bindings.set(agent, dirname(full));

      return null;
    }

    return `eval-judge: read your brief, judge/<case>/brief.md, before anything else, not ${full}`;
  }

  if (tool === 'Write') {
    const own = join(bound, 'verdicts.json');

    return full === own ? null : `eval-judge may write only ${own}, not ${full}`;
  }

  const key = basename(bound);

  if (under(full, 'judge', key) || under(full, 'repos', key)) {
    return null;
  }

  return `eval-judge may read only judge/${key} folders and the checkout repos/${key}, not ${full}`;
}

/** Bindings kept as one file per agent id under the system temporary folder, outside every path a judge may write. */
export function fileBindings(dir: string): Bindings {
  return {
    get: (agent) => {
      try {
        return readFileSync(join(dir, agent), 'utf8');
      } catch {
        return undefined;
      }
    },
    set: (agent, judgeDir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, agent), judgeDir);
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let input: unknown = null;

  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    // Unparsable input carries no agent id, so refusal() refuses it.
  }

  const reason = refusal(input, fileBindings(join(tmpdir(), 'thermos-eval-judges')));

  if (reason !== null) {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 2;
  }
}
