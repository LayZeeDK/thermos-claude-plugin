// PreToolUse hook of the eval-judge agent, on Read, Grep, Glob and Write. A judge is bound to the case of the first
// brief it reads. From then on it may read only the paths `blind` listed in that case's allowed.txt (its judge folder,
// the checkout, and an earlier judging's verdicts) and write only its own verdicts.json, so text in the reviews or the
// checkout cannot have it read the labels or the arms' run folders, or change the harness or another case's verdicts.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Each judge's bound judge folder, by the agent id Claude Code gives its tool calls. */
export interface Bindings {
  get(agent: string): string | undefined;
  set(agent: string, judgeDir: string): void;
}

/** One tool call of a judge, as the hook input gives it. */
export interface Call {
  readonly agent: string;
  readonly tool: string;
  /** The file the call reads or writes, or the folder it searches, resolved against the call's folder. */
  readonly path: string;
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The folder a Glob pattern starts from: the pattern up to its first wildcard, cut back to a whole folder name. */
function globBase(pattern: string): string {
  const wildcard = pattern.search(/[*?[{]/);

  return wildcard === -1 ? pattern : dirname(`${pattern.slice(0, wildcard)}x`);
}

/** The parts of the path the call touches, to resolve against the call's folder, or undefined when it names none. */
function target(tool: string, toolInput: unknown): string[] | undefined {
  if (tool === 'Read' || tool === 'Write') {
    const file = text(field(toolInput, 'file_path'));

    return file === undefined ? undefined : [file];
  }

  const path = text(field(toolInput, 'path'));
  const folder = path === undefined ? [] : [path];

  if (tool === 'Grep') {
    return folder;
  }

  const pattern = text(field(toolInput, 'pattern'));

  return tool === 'Glob' && pattern !== undefined ? [...folder, globBase(pattern)] : undefined;
}

/** The hook input as a call, or why it is refused when it carries no agent id or no path the guard can check. */
export function parseCall(input: unknown): Call | string {
  const agent = text(field(input, 'agent_id'));
  const tool = text(field(input, 'tool_name')) ?? '';

  if (agent === undefined || !/^[\w-]+$/.test(agent)) {
    return 'eval-judge: this call carries no agent id, so its case is unknown';
  }

  const touched = target(tool, field(input, 'tool_input'));

  if (touched === undefined) {
    return `eval-judge: ${tool} call names no path it may use`;
  }

  return { agent, tool, path: resolve(text(field(input, 'cwd')) ?? process.cwd(), ...touched) };
}

/** The path with its links resolved as far as it exists, so a link cannot lead a read out of the allowed paths. */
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

function allowedPaths(judgeDir: string): string[] | undefined {
  const file = join(judgeDir, 'allowed.txt');

  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(canonical) : undefined;
}

/** Why the call is refused, or null when it may go ahead; binds the judge to its case on the read of its brief. */
export function refusal(input: unknown, bindings: Bindings): string | null {
  const call = parseCall(input);

  if (typeof call === 'string') {
    return call;
  }

  const full = canonical(call.path);
  const bound = bindings.get(call.agent);

  if (bound === undefined) {
    if (call.tool !== 'Read' || basename(full) !== 'brief.md' || basename(dirname(dirname(full))) !== 'judge') {
      return `eval-judge: read your brief, judge/<case>/brief.md, before anything else, not ${full}`;
    }

    if (allowedPaths(dirname(full)) === undefined) {
      return `eval-judge: ${dirname(full)} has no allowed.txt; run eval.ts blind again`;
    }

    bindings.set(call.agent, dirname(full));

    return null;
  }

  if (call.tool === 'Write') {
    const own = join(bound, 'verdicts.json');

    return full === own ? null : `eval-judge may write only ${own}, not ${full}`;
  }

  if (allowedPaths(bound)?.some((path) => full === path || full.startsWith(`${path}${sep}`)) === true) {
    return null;
  }

  return `eval-judge may read only the paths in ${join(bound, 'allowed.txt')}, not ${full}`;
}

/** Bindings kept as one file per agent id under the system temporary folder, outside every path a judge may write. */
export function fileBindings(dir: string): Bindings {
  return {
    get: (agent) => (existsSync(join(dir, agent)) ? readFileSync(join(dir, agent), 'utf8') : undefined),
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
