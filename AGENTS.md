# Agent instructions

This repository ports Cursor's Thermos plugin (<https://github.com/cursor/plugins/tree/main/thermos>) to Claude Code.

## Porting rule

Stay as close to upstream Cursor Thermos's prose as possible. Change only frontmatter metadata and agent-specific terms such as tool names: Cursor's `Task` tool becomes the `Agent` tool, its `shell` subagent becomes the `Bash` or `PowerShell` tool, and its `explore` subagent becomes `subagent_type: "Explore"`. Every instruction in the skills and agents stays upstream's.

Claude Code-only frontmatter is fine when it makes upstream's intent work in Claude Code, as `skills:` preloading does for the reviewer agents.

The one intentional divergence: no skill sets `disable-model-invocation: true`, because in Claude Code that field also blocks the Skill tool and `skills:` preloading. Keep it removed, including from new upstream skills.

The porting rule binds `plugins/thermos` in full. `plugins/thermos-experimental` is generated from it by `tools/thermos-experimental-generator/`: its `claude-*` files and `thermos-claude` orchestrator reword upstream only through the overrides in `claude-overrides.ts`, each with its evidence, and a model-specific change sits in `sonnetOnlyOverrides` or `fableOnlyOverrides`, never tagged in the prose. Every change to those files goes through `claude-overrides.ts` and `npm run generate`, never a hand edit.

## Versioning and commits

- Pick each Conventional Commit type by its SemVer effect on the public interface that the CHANGELOG preamble defines. Pull requests merge with a merge commit, so every commit's type lands on `main`.
- Put the version bump and the CHANGELOG entry in their own commits, separate from the changes they describe.
- `thermos-experimental` stays at `0.x.y` and never releases 1.0. A breaking change to it (a `!` commit) bumps its minor version, and every other change bumps its patch version.

## Upstream syncs

Upstream syncs go through `/sync-from-cursor`. That skill sets `disable-model-invocation: true`, so ask the user to type it and let it drive the sync. It runs `npm run generate` to carry the upstream changes into `thermos-experimental`.

## Verification

Verify plugin behaviour on Opus and Sonnet. Judge whether a reviewer agent received its rubric from the preloaded skill in its subagent transcript, not from the model's own answer. Fable works but is unmeasured: run no Fable evals, `claude --model fable -p` sessions, or other Fable measurements.

Write maintainer scripts under `.claude/skills/` and `tools/` as TypeScript that Node.js runs directly (erasable syntax only), with `node:test` unit tests. Register table-driven tests with `muirTestEach` or `muirTestFor` from `@muirjs/madrox-node-test` instead of a loop of `it` calls: `muirTestEach` spreads each row into the callback's arguments when every row is an array and passes no test context, and `muirTestFor` passes the whole row and node:test's `TestContext`. Both deliberately mirror Vitest's `test.each` and `test.for`, title format included. Give each test its own state from a setup function it calls, as [SIFERS](https://medium.com/@kolodny/testing-with-sifers-c9d6bb5b362) describes, instead of `before` or `beforeEach` hooks that fill shared variables. Keep `npm run lint`, `npm run typecheck`, `npm test`, and `npm run mutate` passing, and the workflows passing [actionlint](https://github.com/rhysd/actionlint), which CI runs; mutation testing requires a 100% score with every mutant killed, and a `// Stryker disable` comment needs a reason that shows the mutant is equivalent. While adding tests for survivors, rerun one config with `npx stryker run <config> --incremental`, then confirm with a full run. Develop on the Node.js version in `.node-version` (`lts/krypton`, Node.js 24). `package.json` engines allows Node.js 22.18 and later, the oldest release that runs `.ts` files without flags, and CI also runs the latest Node.js 22. `npm run mutate` needs Node.js 22.20, 24.11 or 26.13 or a later release of that major, as `@muirjs/siryn-node-test` does; Claude Code's npm package supports Node.js 22 and later. CI runs on Linux too: before pushing a change that touches processes, paths or signals, run `npm run test:linux`, which runs `npm test` on the working tree in a Linux container (Docker required).

## Dependency overrides

`package.json` `overrides` lift two versions that `@stryker-mutator/core` 10.1.1 pins below a security fix. Dependabot's weekly `stryker` group brings `@muirjs` patches, and Stryker minor and patch releases once the `@muirjs` peer ranges accept them. Move a Stryker major and the `@muirjs` packages by hand, together: take each package's version under its `stryker-<major>` dist-tag (`madrox-node-test` has none; take its `latest`), and check that each version's `engines.node` still allows the oldest Node.js in `package.json` `engines`. `@muirjs` is 0.x, so its minor releases break. Check both overrides whenever `@stryker-mutator/core` changes version, update the version named here, and remove each once Stryker's own ranges reach the fix:

- `minimatch` `^11.0.8` (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4): Stryker declares `~10.2.4`, and 10.x has no fix. Remove it when Stryker's `minimatch` range has a floor of 11.0.8 or later.
- `qs` `^6.16.1` under `typed-rest-client` (GHSA-6pq8-jhm2-2vcw, GHSA-q8mj-m7cp-5q26): `typed-rest-client` 2.3.1 pins `qs` 6.15.1. Remove it when Stryker's `typed-rest-client` range resolves to one whose `qs` floor is 6.16.1 or later (3.1.3 and later declare `^6.16.1`; 3.0.x and 3.1.0 pin a vulnerable `qs`, and 3.1.1 and 3.1.2 accept 6.16.0).
