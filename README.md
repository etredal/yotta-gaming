# yotta-gaming

Publish browser games to [Yotta Gaming](https://yottagaming.net), a store for small web games. Any game
that runs in a browser from static files works, whatever engine or library it uses.

Publish from a coding agent, from the command line, or automatically on every push to GitHub. There is no
charge, and a person reviews every new game before it goes live.

## Ask your coding agent

Claude Code:

```
/plugin install yotta-gaming --marketplace etredal/yotta-gaming
```

Any agent that supports skills:

```
npx skills add etredal/yotta-gaming
```

Then ask: "Publish this game on Yotta Gaming, and on every push from now on." The agent shows you a link and a
code, and you approve in your browser. There is no token to copy.

## Publish on every push (GitHub Actions)

Publish once, then run this in the project's folder and push the workflow it writes:

```
npx yotta-gaming github
```

It links the repository to your game, so the workflow needs no secret: GitHub signs an identity for each run.
In a workflow of your own, after the build:

```yaml
permissions:
  contents: read
  id-token: write
steps:
  # ... check out and build the game to dist ...
  - uses: etredal/yotta-gaming@main
    with:
      dir: dist
```

[More about automatic publishing](https://yottagaming.net/autopublish)

## Use it as an MCP server

```json
{
  "mcpServers": {
    "yotta-gaming": { "command": "npx", "args": ["-y", "yotta-gaming", "mcp"] }
  }
}
```

| Tool | What it does |
|---|---|
| `yotta_gaming_manifest_reference` | The manifest schema, SDK calls and publishing rules. Read this first |
| `yotta_gaming_init` | Write a starter `yotta-gaming.json` |
| `yotta_gaming_validate` | Check a build with the store's own rules. Uploads nothing |
| `yotta_gaming_login` | Sign in with a link the user approves |
| `yotta_gaming_publish` | Upload a build and send it for review |
| `yotta_gaming_setup_github` | Publish on every push to GitHub |
| `yotta_gaming_build_status` | A build's status, problems and preview link |
| `yotta_gaming_list_games` | Your games and their builds |
| `yotta_gaming_rollback` | Make an earlier build live again |

The server only reads folders inside the one it was started in. The first three tools work without a token.

## Use it from the command line

```
npx yotta-gaming init            # writes yotta-gaming.json; fill it in
npx yotta-gaming validate dist   # checks the build, uploads nothing
npx yotta-gaming login           # approve it in your browser
npx yotta-gaming publish dist    # checks, uploads and sends it for review
npx yotta-gaming github          # from then on, every push publishes
```

Needs Node 18 or newer. There are no dependencies.

## Guides

- [How publishing works](https://yottagaming.net/publish)
- [Full guide for people and coding agents](https://yottagaming.net/llms.txt)
- [Content policy](https://yottagaming.net/content-policy)

The package was called `lumen-gaming` before 0.6.1. Setups made with it keep working.
