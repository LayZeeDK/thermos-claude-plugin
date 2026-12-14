---
name: sync-from-cursor
description: Pull upstream changes from Cursor's Thermos plugin (the cursor/plugins monorepo) into this Claude Code port. Explicit-invocation-only maintainer skill (run /sync-from-cursor) for when you want to sync from cursor, pull upstream thermos changes, or update from cursor/plugins. Handles the monorepo path prefix and the verbatim-vs-transformed file split so upstream edits land safely instead of clobbering the Claude Code adaptations.
disable-model-invocation: true
---

# Sync from Cursor

This repo is a Claude Code port of Cursor's Thermos plugin. Upstream lives in a 17-plugin
monorepo (`cursor/plugins`) with Thermos under the `thermos/` subdirectory; here the plugin
lives in `plugins/thermos/` (a single-plugin marketplace). Conveniently, upstream `thermos/`
maps **1:1** onto our `plugins/thermos/`, which keeps syncing mechanical. Two facts drive the workflow:

- **The `thermos/` prefix must be re-based onto `plugins/thermos/`.** `git diff --relative=thermos` strips the upstream prefix; `git apply --directory=plugins/thermos` re-roots the patch into our plugin directory.
- **Only the two rubric skills match upstream**, so only they can be auto-applied. Their bodies are byte-identical, and their frontmatter lacks upstream's `disable-model-invocation: true` line, which the port removes from every skill (CHANGELOG 1.1.0 explains why). Everything else (`thermos` orchestrator, agents, README, manifests, LICENSE, CHANGELOG) was rewritten for Claude Code and must be reconciled by hand. Auto-applying an upstream diff to those files would overwrite the port's changes.

`git apply --3way` gives the safety net: verbatim files apply cleanly, and if upstream ever
edits them in a way that conflicts it leaves standard conflict markers rather than failing silently.
If a conflict lands next to the removed `disable-model-invocation` line, take upstream's change
and keep that line removed.

## Workflow

1. **Fetch upstream.** Ensure the read-only remote exists, then fetch:
   ```bash
   git remote get-url cursor >/dev/null 2>&1 || git remote add cursor https://github.com/cursor/plugins.git
   git fetch cursor
   ```

2. **Read the baseline.** The plugin manifest keeps the last-synced upstream commit in `metadata.upstream.commit`:
   ```bash
   BASE=$(node -p 'require("./plugins/thermos/.claude-plugin/plugin.json").metadata.upstream.commit')
   ```

3. **See what changed upstream** under Thermos since that baseline. If this is empty, you are already up to date -- stop here.
   ```bash
   git log --oneline "$BASE"..cursor/main -- thermos/
   ```

4. **Auto-apply the verbatim rubric skills.** These are the only files safe to apply mechanically. `--relative=thermos` rewrites `thermos/skills/...` to `skills/...`; `--directory=plugins/thermos` re-roots them under our plugin; `--3way` applies cleanly or leaves conflict markers:
   ```bash
   git diff "$BASE"..cursor/main --relative=thermos \
     -- thermos/skills/thermo-nuclear-review thermos/skills/thermo-nuclear-code-quality-review \
     | git apply --3way --directory=plugins/thermos
   ```
   If there are no changes to these two skills, this is a harmless no-op. Resolve any conflict markers before continuing.

5. **Review the transformed files by hand.** For everything else, show the upstream diff and hand-port only the substantive changes into the Claude Code versions -- never pipe this into `git apply`:
   ```bash
   git diff "$BASE"..cursor/main --relative=thermos \
     -- thermos/skills/thermos thermos/agents thermos/README.md \
        thermos/.cursor-plugin/plugin.json thermos/LICENSE thermos/CHANGELOG.md thermos/assets
   ```
   Use the path map below to find each file's Claude Code counterpart. Preserve the port's
   adaptations (Claude frontmatter, `Bash`/`PowerShell`/`Explore`/`Agent` orchestration, install commands,
   dual-copyright LICENSE); only carry over the actual upstream content changes.

6. **Regenerate `thermos-experimental`.** Its skills and agents are generated from the files this sync just updated. The generator fails and names any override in `tools/thermos-experimental-generator/claude-overrides.ts` whose upstream text changed; re-port that override to the new text (for a section override, also its `sha256`) and run `npm run generate` again:
   ```bash
   npm run generate
   ```
   When the regenerated files change, `thermos-experimental` needs its own version bump (patch, or minor for a breaking change) and CHANGELOG entry, each in its own commit (see `AGENTS.md`). Write the entry after step 7 prints its "Based on Cursor Thermos ..." line.

7. **Advance the baseline** once the sync is applied and verified, so the next run diffs from here. The script writes upstream's version and commit into the manifest's `metadata.upstream` and prints the "Based on Cursor Thermos ..." line for the next CHANGELOG entry:
   ```bash
   node .claude/skills/sync-from-cursor/advance-baseline.ts
   ```

Then review the working tree (`git status`, `git diff`) and commit the sync.

## Path map (upstream -> ours)

| Upstream (`cursor/plugins`) | This repo |
|:----------------------------|:----------|
| `thermos/skills/<name>/SKILL.md` | `plugins/thermos/skills/<name>/SKILL.md` |
| `thermos/agents/thermo-nuclear-review-subagent.md` | `plugins/thermos/agents/thermo-nuclear-reviewer.md` |
| `thermos/agents/thermo-nuclear-code-quality-review-subagent.md` | `plugins/thermos/agents/thermo-nuclear-code-quality-reviewer.md` |
| `thermos/README.md` | `plugins/thermos/README.md` |
| `thermos/CHANGELOG.md` | `plugins/thermos/CHANGELOG.md` |
| `thermos/LICENSE` | `plugins/thermos/LICENSE` |
| `thermos/assets/logo.png` | `plugins/thermos/assets/logo.png` (byte-identical copy; if upstream changes it, copy the file over) |
| `thermos/.cursor-plugin/plugin.json` | `plugins/thermos/.claude-plugin/plugin.json` (+ root `.claude-plugin/marketplace.json`) |

## File buckets

**Verbatim -- auto-apply (step 4):**
- `plugins/thermos/skills/thermo-nuclear-review/SKILL.md`
- `plugins/thermos/skills/thermo-nuclear-code-quality-review/SKILL.md`

**Transformed -- review and hand-port (step 5), never auto-apply:**
- `plugins/thermos/skills/thermos/SKILL.md` (orchestration uses the Claude Code `Agent` tool with plugin-qualified `subagent_type` names; adds `argument-hint` and drops `disable-model-invocation`)
- `plugins/thermos/agents/*.md` (Claude frontmatter `color`, plus `skills` to preload the matching rubric, and no `model`, like upstream; "Parent orchestration" swaps only the tool names)
- `plugins/thermos/README.md` (port notice + Claude Code install commands + the pointer to `thermos-experimental`)
- `plugins/thermos/.claude-plugin/plugin.json` and root `.claude-plugin/marketplace.json` (Claude manifest layout)
- `plugins/thermos/LICENSE` (combined MIT: Cursor + porter)
- `plugins/thermos/CHANGELOG.md`

If a brand-new file appears upstream (a new skill or agent), decide which bucket it belongs to:
a pure rubric is usually verbatim; anything with Cursor-specific syntax needs porting.
Remove `disable-model-invocation: true` from any new skill, whichever bucket it lands in.
A new upstream skill or agent reaches `thermos-experimental` only once `FILES` in
`tools/thermos-experimental-generator/claude-overrides.ts` lists it.
