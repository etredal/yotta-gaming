---
name: publish-browser-game
description: Publish or auto-publish a browser game (HTML5, WebGL, canvas, Phaser, Godot web export, any engine) to a public game store. Use when the user wants to put a web game online, share or release it, get players, deploy it on every push to GitHub, or update a game already on Yotta Gaming.
---

# Publish a browser game

Puts a browser game on [Yotta Gaming](https://yottagaming.net), a store for small web games. There is no
charge. A person reviews a new game before it goes live. Any game that runs from static files works.

Only publish when the user asked for it. They are responsible for what goes up, and need the right to
everything in the game.

## Steps

1. Build the game to a folder of static files with relative paths (Vite: `npx vite build --base ./`).
2. `npx -y yotta-gaming init` writes `yotta-gaming.json`. Fill in the title, tagline, description, tags and
   controls from the project. Don't invent features.
3. `npx -y yotta-gaming validate dist --json` checks everything and uploads nothing. Each problem has a code
   and a path. Fix them and run it again.
4. Sign in: `npx -y yotta-gaming login --no-wait` prints a link and a code. Show both to the user and wait for
   them to approve in their browser. Then run the same command again to finish. Never ask for a password or
   a token in chat.
5. `npx -y yotta-gaming publish dist --json` uploads it and sends it for review. Give the user the preview
   link from the answer and tell them what `next` says.

## Publish on every push to GitHub

After the first publish, run `npx -y yotta-gaming github` in the project folder. It links the GitHub
repository to the game and writes `.github/workflows/yotta-gaming.yml`. Check its build steps, then commit
and push it if the user agrees. No secret is needed.

## Updates

Raise `version` in `yotta-gaming.json`, or publish with `--bump` to use the next free version. Don't retry
in a loop on `REVIEW_LIMIT`, `NEW_GAME_LIMIT` or `GAME_LIMIT`: tell the user.

## More

Read https://yottagaming.net/llms.txt for the store pictures (worth making), the optional SDK for
leaderboards, cloud saves and multiplayer, every limit, and the content rules.
