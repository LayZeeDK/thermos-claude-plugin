// PreToolUse hook of the eval-judge agent: a judge may write only a file named verdicts.json in a folder under a
// folder named judge, so text in the reviews or the checkout cannot have it change the harness, the labels or the
// reports. It does not tell one case's verdicts from another's.
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Why the write is refused, or null when the path is a `judge/<case>/verdicts.json`. */
export function refusal(input: unknown): string | null {
  const toolInput = typeof input === 'object' && input !== null && 'tool_input' in input ? input.tool_input : undefined;
  const path = typeof toolInput === 'object' && toolInput !== null && 'file_path' in toolInput ? toolInput.file_path : undefined;

  if (typeof path !== 'string') {
    return 'eval-judge may write only judge/<case>/verdicts.json, and this write names no file_path';
  }

  const full = resolve(path);

  if (basename(full) === 'verdicts.json' && basename(dirname(dirname(full))) === 'judge') {
    return null;
  }

  return `eval-judge may write only judge/<case>/verdicts.json, not ${full}`;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let input: unknown = null;

  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    // Unparsable input names no file, so refusal() refuses it.
  }

  const reason = refusal(input);

  if (reason !== null) {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 2;
  }
}
