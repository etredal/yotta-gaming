# yotta-gaming

Publish browser games to [Yotta Gaming](https://yottagaming.net), a store for small web games. Any game
that runs in a browser from static files works, whatever engine or library it uses.

This repository holds the command line tool, the MCP server for coding agents, and the game SDK. There
is no charge to publish, and a person reviews every release before it goes live.

## Use it from a coding agent (MCP)

Sign in at [yottagaming.net](https://yottagaming.net/#/dev), create an API token on the Developers page,
then add the server to Claude Code, Cursor or any other MCP client:

```json
{
  "mcpServers": {
    "yotta-gaming": {
      "command": "npx",
      "args": ["-y", "yotta-gaming", "mcp"],
      "env": { "YOTTA_GAMING_TOKEN": "ldt_..." }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `yotta_gaming_manifest_reference` | The manifest schema, SDK calls and publishing rules. Read this first |
| `yotta_gaming_init` | Write a starter `yotta-gaming.json` |
| `yotta_gaming_validate` | Check a build with the store's own rules. Uploads nothing |
| `yotta_gaming_publish` | Upload a build and send it for review |
| `yotta_gaming_build_status` | A build's status, problems and preview link |
| `yotta_gaming_list_games` | Your games and their builds |
| `yotta_gaming_rollback` | Make an earlier build live again |

The server only reads folders inside the one it was started in. The first three tools work without a token.

## Use it from the command line

```
npx yotta-gaming init            # writes yotta-gaming.json; fill it in
npx yotta-gaming validate dist   # checks the build, uploads nothing
npx yotta-gaming login           # paste an API token
npx yotta-gaming publish dist    # checks, uploads and sends it for review
```

Needs Node 18 or newer. There are no dependencies.

## Guides

- [How publishing works](https://yottagaming.net/publish)
- [Full guide for people and coding agents](https://yottagaming.net/llms.txt)
- [Content policy](https://yottagaming.net/content-policy.html)

The package was called `lumen-gaming` before 0.6.1. Setups made with it keep working.
