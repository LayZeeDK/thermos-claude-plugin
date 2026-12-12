// Generates plugins/thermos-experimental/{skills,agents} from the upstream Thermos files that claude-overrides.ts
// names, with its edits and overrides applied. `node tools/thermos-experimental-generator/generate.ts` rewrites them;
// `--check` only reports what differs.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  FILES,
  OUT_DIRS,
  fableOnlyOverrides,
  sharedOverrides,
  sonnetOnlyOverrides,
  type Edit,
  type FileSpec,
  type FrontmatterValue,
  type Override,
} from './claude-overrides.ts';

/** Absolute path of the repository root, found from this script's place in `tools/thermos-experimental-generator/`. */
export const ROOT = join(import.meta.dirname, '..', '..');

/** Splits a file into its body lines, after normalizing CRLF and removing the frontmatter and the blank line after it. */
export function parse(path: string, text: string): string[] {
  const normalized = text.replaceAll('\r\n', '\n');
  const frontmatter = /^---\n[\s\S]*?\n---\n\n/.exec(normalized)?.[0];

  if (frontmatter === undefined) {
    throw new Error(`${path} does not start with frontmatter and a blank line`);
  }

  return normalized.slice(frontmatter.length).split('\n');
}

/** Index of the one line at or after `from` that starts with `prefix`. */
// Stryker disable next-line MuirProteusJsNumericLiteral: every index is at least 0, so a default of -1 selects the same lines.
function findLine(lines: readonly string[], prefix: string, source: string, from = 0): number {
  const matches = lines.flatMap((line, i) => (i >= from && line.startsWith(prefix) ? [i] : []));

  if (matches.length !== 1) {
    throw new Error(`${source}: ${matches.length} lines start with ${JSON.stringify(prefix)}, not 1`);
  }

  return matches[0];
}

/** SHA-256 of `text` in hex, as section edits record it. */
export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Applies `edits` in order to `text`, the body of the upstream file at `source`. */
export function applyEdits(source: string, text: string, edits: readonly Edit[]): string {
  return edits.reduce((current, edit) => {
    if ('from' in edit) {
      const parts = current.split(edit.from);

      if (parts.length !== 2) {
        throw new Error(`${source}: ${JSON.stringify(edit.from)} occurs ${parts.length - 1} times, not once`);
      }

      return parts.join(edit.to);
    }

    const lines = current.split('\n');

    if ('after' in edit) {
      // Stryker disable next-line MuirProteusJsNumericLiteral: splice treats a negative deleteCount as 0.
      lines.splice(findLine(lines, edit.after, source) + 1, 0, ...edit.insert);
    } else if ('line' in edit) {
      lines.splice(findLine(lines, edit.line, source), 1, ...edit.to);
    } else {
      const start = findLine(lines, edit.section, source);
      const end = findLine(lines, edit.until, source, start + 1);
      const actual = sha256(lines.slice(start, end).join('\n'));

      if (actual !== edit.sha256) {
        throw new Error(
          `${source}: the section from ${JSON.stringify(edit.section)} to ${JSON.stringify(edit.until)} changed: ` +
            `sha256 ${actual}, the override expects ${edit.sha256}`,
        );
      }

      lines.splice(start, end - start, ...edit.to);
    }

    return lines.join('\n');
  }, text);
}

/** Writes frontmatter in object order: strings and booleans as JSON, string arrays as unquoted YAML lists. */
export function renderFrontmatter(frontmatter: Readonly<Record<string, FrontmatterValue>>): string {
  const lines = Object.entries(frontmatter).flatMap(([key, value]) =>
    typeof value === 'object' ? [`${key}:`, ...value.map((item) => `  - ${item}`)] : [`${key}: ${JSON.stringify(value)}`],
  );

  return ['---', ...lines, '---', '', ''].join('\n');
}

/** The default override arrays, in the order the generator applies them. */
export const OVERRIDES: readonly Override[] = [...sharedOverrides, ...sonnetOnlyOverrides, ...fableOnlyOverrides];

/**
 * Generates every file of `files` from upstream files read by `read`: output path -> content. Each file gets its own
 * edits, then the overrides that name its path, in order.
 */
export function generate(
  read: (path: string) => string,
  files: readonly FileSpec[] = FILES,
  overrides: readonly Override[] = OVERRIDES,
): Map<string, string> {
  const unknown = overrides.filter((override) => !files.some((file) => file.path === override.path));

  if (unknown.length > 0) {
    throw new Error(`overrides name no generated file: ${unknown.map((override) => override.path).join(', ')}`);
  }

  return new Map(
    files.map((file) => {
      const edits = [...file.edits, ...overrides.filter((override) => override.path === file.path).map((override) => override.edit)];
      const body = applyEdits(file.source, parse(file.source, read(file.source)).join('\n'), edits);

      return [file.path, renderFrontmatter(file.frontmatter) + body];
    }),
  );
}

function generateIn(root: string): Map<string, string> {
  return generate((path) => readFileSync(join(root, path), 'utf8'));
}

/** Replaces the generated directories under `root` with freshly generated files. */
export function write(root: string): void {
  const files = generateIn(root);

  for (const dir of OUT_DIRS) {
    rmSync(join(root, dir), { recursive: true, force: true });
  }

  for (const [path, content] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Names each generated file under `root` that differs or is missing, and each extra file in the generated directories. */
export function check(root: string): string[] {
  const files = generateIn(root);
  const expected = new Set([...files.keys()].map((path) => join(root, path)));
  const extra = OUT_DIRS.flatMap((dir) =>
    existsSync(join(root, dir))
      ? readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && !expected.has(join(entry.parentPath, entry.name)))
          .map((entry) => `extra: ${relative(root, join(entry.parentPath, entry.name))}`)
      : [],
  );
  const stale = [...files].flatMap(([path, content]) => {
    if (!existsSync(join(root, path))) {
      return [`missing: ${path}`];
    }

    return readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n') === content ? [] : [`differs: ${path}`];
  });

  return [...stale, ...extra];
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv.includes('--check')) {
    const problems = check(ROOT);

    for (const problem of problems) {
      console.error(problem);
    }

    process.exitCode = problems.length === 0 ? 0 : 1;
  } else {
    write(ROOT);
  }
}
