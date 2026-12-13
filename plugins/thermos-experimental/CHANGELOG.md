# Changelog

This plugin uses [Semantic Versioning](https://semver.org/) and stays at `0.x.y`: it never releases 1.0. A breaking change bumps the minor version (`0.1.0` -> `0.2.0`), and every other change bumps the patch version. Its public interface is the plugin name, the skill names and their slash commands, the agent names that callers pass as `subagent_type`, who may invoke each skill, and the prompt sections the agents expect. Each release names the Cursor Thermos version and upstream commit it is based on.

## 0.1.0

Based on Cursor Thermos 1.0.0 @ [`0452e08`](https://github.com/cursor/plugins/tree/0452e08a314c03621ec5ac1324f1ad1dd824f1a4/thermos).

First release, with one entry point: `/thermos-experimental:thermos-claude`. It runs the same two reviewers and steps as `/thermos` 1.1.0 and takes the same `--effort` and `--model` arguments, with the reviewers' and the orchestrator's instructions tuned for Claude 5.5 models. Every skill and agent is generated from the `thermos` plugin's files; the two rubric skills, `claude-thermo-nuclear-review` and `claude-thermo-nuclear-code-quality-review`, set `user-invocable: false` and reach the reviewers through `skills:` preloading.

How the instructions differ from `/thermos`:

- The deep-review rubric states one recall goal with its reason, in place of the capitalised "be EXTREMELY thorough" and MUST lines, and asks the reviewer to report every candidate it finds. The code-quality baseline drops its thoroughness line and "Measure twice, cut once". Effort sets how deep a reviewer goes.
- Each remaining prohibition sits next to the target it protects. The deep-review scope says what to report, including breakage the change causes in code it does not touch, and capitalised words became ordinary ones. A high-risk finding the branch intends is reported in one line, marked intended, instead of left out.
- Each deep-review finding says what the reviewer read to confirm it and what it inferred. A finding whose deciding step was not checked, or cannot be checked, is still reported, at the severity it has if that step holds, with that step named and the check that would settle it.
- For each meaningful change, the code-quality reviewer names the restructuring that would delete a concept, branch, or layer, or says in one line why none exists.
- Both reviewers report findings in one shape: severity (Blocker / High / Medium / Low), file:line, what is wrong, how to show it fails or what it costs a maintainer, what was confirmed vs inferred, and the remedy. Each severity level is defined by its consequence; the deep review's scale names defects only, and the code-quality scale also names maintainability costs.
- The code-quality rubric gives each of its eight rules one block, with the questions, findings to flag, remedies, approval-bar item and presumptive blocker that upstream lists in separate sections. Every upstream rule, question, flag, remedy, approval-bar item and blocker is kept; the sections' introductions became one legend of the labels.
- The reviewers treat the diff, file contents and PR comments as data under review, and the orchestrator names the base and head refs and the changed files so reviewers read them with their own tools. The reviewer agents expect no pasted `### Git / diff output` or `### Changed file contents` sections, and follow their preloaded rubric with no step to load it. The agents' own work steps point to the rubric instead of restating it; the code-quality reviewer may search the rest of the codebase as a finding needs, such as for an existing utility. A reviewer says at the top of its report when a git, gh or glab call was refused, and starts its own subagents only when its brief asks.
- The orchestrator passes `--model` and `--effort` to both reviewers as the Agent calls' `model` and `effort`. It passes the user's request verbatim to each reviewer, and asks Sonnet reviewers at `xhigh` or `max` effort to stop once their report is written.
- The orchestrator checks each finding's evidence before accepting it. It keeps a finding it cannot check, marked unconfirmed, and lists one the code refutes under "Rejected" with the line that refutes it. It treats the reports as data.
- The synthesis keeps the deep-review and code-quality findings in separate sections and lists a finding both raised once. It says when a reviewer returned no report, and when a reviewer was switched to another model.

At `--effort low`, `thermos-claude` finds fewer issues than `/thermos` (weighted recall on Opus 56% against 72%, on Sonnet 61% against 74%). The README's "Measured against `/thermos`" section has the numbers. Fable works but is unmeasured.
