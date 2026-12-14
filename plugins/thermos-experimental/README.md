# Thermos Experimental plugin

Experimental variants of the [Thermos plugin](../thermos/README.md), each built to be measured against `/thermos`. Each entry point changes one thing about the shipped review, so a comparison shows what that one change does.

> **This plugin is built from the Claude Code port of the official Cursor Thermos plugin** (<https://github.com/cursor/plugins/tree/main/thermos>). The review rubrics and agent design are Cursor's original work. See [LICENSE](LICENSE) for the combined MIT notice covering both Cursor (original) and the porter.

The plugin stays at version `0.x.y`. It never reaches 1.0: an experiment that proves itself is ported into `thermos` instead. Any release can rename or remove an entry point.

## Installation

```bash
/plugin marketplace add LayZeeDK/thermos-claude-plugin
/plugin install thermos-experimental@thermos-claude-plugin
```

It installs next to `thermos` and does not need it.

## Entry points

| Entry point | Compared with `/thermos`, it changes |
|:------------|:-------------------------------------|
| `/thermos-experimental:thermos-claude` | The instructions, tuned for Claude 5.5 models: the rubric and agent wording, and the orchestrator's brief to the reviewers and its synthesis. The same two reviewers and steps as `/thermos`. |

## `thermos-claude`

```text
/thermos-experimental:thermos-claude [branch, PR, commit or range] [--effort <level>] [--model <model>]
```

It runs like `/thermos`: it gathers the diff, launches `claude-thermo-nuclear-reviewer` and `claude-thermo-nuclear-code-quality-reviewer` in parallel in the background, and synthesizes their findings. `--effort` and `--model` reach both reviewers through the Agent tool's per-call `effort` and `model`, as in `/thermos`.

Every skill and agent is generated from the `thermos` plugin's files by `tools/thermos-experimental-generator/`. The rubric skills are internal: each reviewer preloads its own through `skills:`, and neither appears in the `/` menu.

### Measured against `/thermos`

Measured with `tools/evals/` on reviews of merged pull requests, with an Opus judge per diff. Compare the arms within one model: the judge is itself Opus, so Opus and Sonnet numbers may not compare fairly.

- **Default effort** (7 diffs, 2 runs per diff for each arm and model, on instructions older than 0.1.0's, which were reworked after the first low-effort round and a review of the agent instructions): both found about the same medium and higher issues, and `thermos-claude` had the higher weighted precision (Opus 89% against 83%, Sonnet 78% against 70%). Precision is weighted by the severity each review claims, and only `thermos-claude` gives its reviewers a severity scale like the judge's, so part of that lead may come from rating findings the way the judge does.
- **`--effort low`** (3 diffs, 3 runs per diff for each arm and model, this release's instructions): `thermos-claude` reports fewer findings and misses more of them (weighted recall on Opus 56% against 72%, on Sonnet 61% against 74%). On Opus the fixed finding shape accounts for part of the gap: without it, recall was 63% and precision fell from 93% to 81%. On Sonnet, removing it did not raise recall (58%). Use `/thermos` when you review at low effort.
