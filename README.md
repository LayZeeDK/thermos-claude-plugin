# thermos-claude-plugin

A Claude Code plugin marketplace with two plugins built on Cursor's official Thermos branch-review plugin:

| Plugin | What it is | Command |
|:-------|:-----------|:--------|
| [`thermos`](plugins/thermos/README.md) | The Claude Code port of Cursor's Thermos, which keeps upstream's prose | `/thermos` |
| [`thermos-experimental`](plugins/thermos-experimental/README.md) | Experimental variants measured against `/thermos`, at version `0.x.y` | `/thermos-experimental:thermos-claude` |

`thermos-claude` runs the same two reviewers and steps as `/thermos`, with instructions tuned for Claude 5.5 models. Its README compares the two on reviews of merged pull requests and says when to use `/thermos` instead.

## Install

```bash
/plugin marketplace add LayZeeDK/thermos-claude-plugin
/plugin install thermos@thermos-claude-plugin
/plugin install thermos-experimental@thermos-claude-plugin
```

Install either plugin or both. `thermos-experimental` does not need `thermos`.

## Repository

- [`plugins/thermos/`](plugins/thermos/): the port. Its skills and agents follow upstream Cursor Thermos.
- [`plugins/thermos-experimental/`](plugins/thermos-experimental/): generated from `plugins/thermos` by [`tools/thermos-experimental-generator/`](tools/thermos-experimental-generator/). Each change to upstream's prose is an override in `claude-overrides.ts`, stored with its evidence; `npm run generate` writes the plugin.
- [`tools/evals/`](tools/evals/): the eval runner that measures `thermos-claude` against `/thermos` on merged pull requests.

## License

MIT. See [`plugins/thermos/LICENSE`](plugins/thermos/LICENSE) and [`plugins/thermos-experimental/LICENSE`](plugins/thermos-experimental/LICENSE). Both plugins port Cursor's Thermos plugin; each license names both Cursor (original) and the porter.
