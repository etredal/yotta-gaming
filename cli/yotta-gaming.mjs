#!/usr/bin/env node
// Yotta Gaming CLI: publish a browser game to Yotta Gaming.
//
//   yotta-gaming init [dir]              write a starter yotta-gaming.json
//   yotta-gaming validate [dir]          check the bundle and manifest locally (same rules as the server)
//   yotta-gaming login [token]           sign in: your person approves it in a browser (or save a token you have)
//         --no-wait               print the address and stop; run login again once it is approved
//   yotta-gaming publish [dir]           validate, upload and publish (new games are reviewed by a person)
//         --bump                  use the next free version when this one was already published
//         --no-publish            upload and check only; publish later from the Developers page
//   yotta-gaming github [dir]            publish on every push: link the GitHub repository and write a workflow
//         --repo <owner/name>     the repository, when it isn't the "origin" remote
//   yotta-gaming status <build-id>       where a build is
//   yotta-gaming games                   your games and their builds
//   yotta-gaming rollback <game> <build> make an earlier build live again
//   yotta-gaming mcp                     run as an MCP server (stdio) for coding agents
//   yotta-gaming version                 print the CLI's version
//
// The older names lumen-gaming.json, LUMEN_GAMING_TOKEN and LUMEN_GAMING_API are still accepted.
//
// Options: --api <url> (or YOTTA_GAMING_API), --json for machine-readable output.
// Token: YOTTA_GAMING_TOKEN, GitHub's own in a workflow of a linked repository, or the one saved by `yotta-gaming login` in ~/.yotta-gaming/credentials.json.
//
// Where yotta-gaming.json comes from: <dir>/yotta-gaming.json if your build copies it there, otherwise the
// folder above <dir> (project/yotta-gaming.json for project/dist), otherwise ./yotta-gaming.json (its screenshots are added from there too).
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join, resolve, dirname, basename, relative, sep, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { MANIFEST_NAMES, validateManifest, validateFiles, cleanPath, storeFiles } from '../server/src/manifest.js';

const HERE = dirname(fileURLToPath(import.meta.url));
// The CLI package's version. Bump it whenever anything packed by scripts/pack-cli.mjs changes:
// released versions are permanent, and the build refuses to change one.
const VERSION = '0.9.0';
const DEFAULT_API = 'https://yottagaming.net';
const CRED_FILE = join(homedir(), '.yotta-gaming', 'credentials.json');
const OLD_CRED_FILE = join(homedir(), '.lumen-gaming', 'credentials.json');
const PENDING_FILE = join(homedir(), '.yotta-gaming', 'login.json');
const SCHEMA_FILE = join(HERE, '..', 'public', 'yotta-gaming.schema.json');

// --- config -------------------------------------------------------------------------------

function args(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--api') out.flags.api = argv[++i];
    else if (a === '--repo') out.flags.repo = argv[++i];
    else if (a.startsWith('--')) out.flags[a.slice(2)] = true;
    else out._.push(a);
  }
  return out;
}
// Everything was called lumen-gaming until 0.6.0: the old setting, login and file names still work.
const env = name => process.env[`YOTTA_GAMING_${name}`] ?? process.env[`LUMEN_GAMING_${name}`];
function creds() {
  for (const f of [CRED_FILE, OLD_CRED_FILE]) { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { /* not there */ } }
  return {};
}
const apiBase = flags => (flags.api ?? env('API') ?? creds().api ?? DEFAULT_API).replace(/\/+$/, '');
let actionsToken = null; // see fromActions()
const token = () => env('TOKEN') || actionsToken || creds().token || null;

class CliError extends Error {
  constructor(message, extra = {}) { super(message); Object.assign(this, extra); }
}

async function call(api, path, { method = 'GET', body, raw, auth = true } = {}) {
  const t = auth && token();
  if (auth && !t) throw new CliError('Not signed in. Run `npx yotta-gaming login` (MCP tool: yotta_gaming_login) and have your person approve it in their browser. In CI, link the repository with `npx yotta-gaming github`, or set YOTTA_GAMING_TOKEN.', { code: 'AUTH_REQUIRED' });
  let res;
  try {
    res = await fetch(api + path, {
      method,
      headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
  } catch (err) {
    throw new CliError(`Can't reach ${api} (${err.cause?.code ?? err.message})`, { code: 'NETWORK' });
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : { error: `HTTP ${res.status}` };
  if (!res.ok) throw new CliError(data.error ?? `HTTP ${res.status}`, { code: data.code ?? `HTTP_${res.status}`, problems: data.problems, status: res.status });
  return data;
}

/** In a GitHub workflow with `id-token: write`: trades GitHub's signed token for one that publishes `game`. */
async function fromActions(api, game) {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, secret = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (env('TOKEN') || actionsToken || !url || !secret) return;
  const res = await fetch(`${url}&audience=yotta-gaming-publish`, { headers: { authorization: `Bearer ${secret}` } }).catch(() => null);
  const signed = res?.ok ? (await res.json()).value : null;
  if (!signed) throw new CliError('GitHub gave this workflow no identity token. The job needs `permissions: id-token: write`.', { code: 'NETWORK' });
  actionsToken = (await call(api, '/api/dev/auth/github-actions', { method: 'POST', body: { token: signed, game }, auth: false })).token;
}

// --- bundle -------------------------------------------------------------------------------

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue; // .DS_Store, .git ...
    const p = join(dir, name);
    const s = lstatSync(p);
    if (s.isSymbolicLink()) continue; // never follow a link out of the build folder
    if (s.isDirectory()) walk(p, base, out);
    else out.push({ path: relative(base, p).split(sep).join('/'), size: s.size, abs: p });
  }
  return out;
}

/** True if `p` is `dir` or somewhere inside it. */
const inside = (dir, p) => { const r = relative(resolve(dir), resolve(p)); return !r.startsWith('..') && !isAbsolute(r); };

/** The manifest in a folder: yotta-gaming.json, or its older name. */
const findManifest = dir => MANIFEST_NAMES.map(n => resolve(dir, n)).find(p => existsSync(p));
// What it is called in the upload. Every version of the server takes this name.
const WIRE_MANIFEST = 'lumen-gaming.json';

/** The files to upload ({ path, size, abs }) and the manifest, without touching the network. */
function bundle(dir = '.') {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new CliError(`"${dir}" is not a folder. Build your game first (e.g. vite build --base ./).`, { code: 'NO_BUNDLE' });
  const files = walk(root);
  let manifestPath = findManifest(root);
  if (manifestPath) {
    const own = relative(root, manifestPath);
    for (let i = files.length - 1; i >= 0; i--) if (MANIFEST_NAMES.includes(files[i].path) && files[i].path !== own) files.splice(i, 1);
    files.find(f => f.path === own).path = WIRE_MANIFEST;
  } else {
    // ./yotta-gaming.json only counts for a folder inside the current one, so a stray path can't pick it up.
    manifestPath = findManifest(join(root, '..')) ?? (inside(process.cwd(), root) ? findManifest('.') : undefined);
    if (!manifestPath) throw new CliError(`No yotta-gaming.json in ${dir}, the folder above it, or here. Run \`yotta-gaming init\` to write one.`, { code: 'MANIFEST_MISSING' });
    files.push({ path: WIRE_MANIFEST, size: statSync(manifestPath).size, abs: manifestPath });
  }
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (err) {
    throw new CliError(`${basename(manifestPath)} is not valid JSON: ${err.message}`, { code: 'MANIFEST_INVALID' });
  }
  // The pictures and clip named in the manifest but not in the build: take them from beside yotta-gaming.json.
  for (const s of storeFiles(manifest)) {
    const p = cleanPath(s);
    if (!p || files.some(f => f.path === p)) continue;
    const abs = join(dirname(manifestPath), p);
    if (existsSync(abs)) files.push({ path: p, size: statSync(abs).size, abs });
  }
  const problems = [...validateFiles(files), ...validateManifest(manifest, files)];
  return { root, files, manifest, manifestPath, problems };
}

// --- commands -----------------------------------------------------------------------------

async function cmdValidate(dir) {
  const b = bundle(dir);
  return { ok: !b.problems.length, game: b.manifest.id, version: b.manifest.version, files: b.files.length,
    bytes: b.files.reduce((t, f) => t + f.size, 0), manifest: relative(process.cwd(), b.manifestPath) || basename(b.manifestPath), problems: b.problems,
    hints: artHints(b.manifest) };
}

/** Advice that doesn't block publishing: store art the store would otherwise crop or draw itself. */
function artHints(m) {
  const im = m.images ?? {};
  const missing = ['wide', 'tall', 'square', 'logo'].filter(k => !im[k]);
  if (!missing.length) return [];
  if (missing.length === 4) return [`No store art: the store will ${m.cover ? 'crop the cover for every tile' : 'draw a plain picture from "art"'}. Add "images" (wide, tall, square, logo): see "Store art" in llms.txt.`];
  return [`images is missing ${missing.join(', ')}: the store will crop ${im.wide ? 'the wide picture' : 'the cover'} instead. See "Store art" in llms.txt.`];
}

const semver = v => String(v).match(/^\d+\.\d+\.\d+/)?.[0].split('.').map(Number) ?? [0, 0, 0];
const later = (a, b) => { const x = semver(a), y = semver(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

/** Gives the build the version after the newest one uploaded, unless its own is already newer. yotta-gaming.json stays as it is. */
async function bump(api, b) {
  const { games } = await call(api, '/api/dev/games');
  const newest = (games.find(g => g.id === b.manifest.id)?.builds ?? []).map(x => x.version).sort(later).pop();
  if (!newest || later(b.manifest.version, newest) > 0) return;
  const [x, y, z] = semver(newest);
  b.manifest.version = `${x}.${y}.${z + 1}`;
  const f = b.files.find(x => x.path === WIRE_MANIFEST);
  f.data = Buffer.from(JSON.stringify(b.manifest));
  f.size = f.data.length;
}

async function cmdPublish(dir, { api, publish = true, bump: next = false, log = () => {} }) {
  const b = bundle(dir);
  if (b.problems.length) throw new CliError('The bundle has problems; nothing was uploaded.', { code: 'BUILD_INVALID', problems: b.problems });
  await fromActions(api, b.manifest.id);
  if (next) await bump(api, b);
  log(`Checking ${b.manifest.id} v${b.manifest.version}: ${b.files.length} files`);
  const start = await call(api, '/api/dev/builds', { method: 'POST', body: { manifest: b.manifest, files: b.files.map(({ path, size }) => ({ path, size })) } });
  if (start.created) log(`New game "${b.manifest.id}" registered to you.`);
  log(`Build ${start.build}: uploading`);
  const byPath = new Map(b.files.map(f => [f.path, f]));
  let done = 0;
  const queue = [...start.uploads];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let u; (u = queue.shift());) {
      await call(api, u.url, { method: 'PUT', raw: byPath.get(u.path).data ?? readFileSync(byPath.get(u.path).abs) });
      done++;
      if (done % 10 === 0 || done === start.uploads.length) log(`  ${done}/${start.uploads.length}`);
    }
  }));
  const result = await call(api, `/api/dev/builds/${start.build}/finish`, { method: 'POST', body: { publish } });
  if (result.status === 'failed') throw new CliError('The server rejected the build.', { code: 'BUILD_FAILED', problems: result.problems, build: result.id });
  return { ...result, storeUrl: result.status === 'live' ? `${api}/${result.game}` : null };
}

function cmdInit(dir = '.') {
  const target = resolve(dir, 'yotta-gaming.json');
  const old = findManifest(dir);
  if (old) throw new CliError(`${relative(process.cwd(), old)} already exists`, { code: 'EXISTS' });
  let pkg = {};
  try { pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')); } catch { /* not a node project */ }
  const id = String(pkg.name ?? resolve(dir).split(sep).pop()).toLowerCase().replace(/^@.*\//, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'my-game';
  const title = id.split('-').map(w => w[0]?.toUpperCase() + w.slice(1)).join(' ');
  const manifest = {
    $schema: 'https://yottagaming.net/yotta-gaming.schema.json',
    id, title,
    tagline: 'One sentence that sells the game.',
    version: pkg.version && /^\d+\.\d+\.\d+/.test(pkg.version) ? pkg.version : '0.1.0',
    tags: ['Arcade'],
    sessionMinutes: [2, 10],
    input: ['keyboard'],
    description: ['A paragraph or two about the game.'],
    controls: [['WASD', 'Move']],
    achievements: [],
    leaderboards: [],
    screenshots: [],
  };
  writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n');
  return { ok: true, file: relative(process.cwd(), target) || 'yotta-gaming.json', manifest };
}

function saveToken(tok, api) {
  mkdirSync(dirname(CRED_FILE), { recursive: true });
  writeFileSync(CRED_FILE, JSON.stringify({ token: tok, api }, null, 2), { mode: 0o600 });
}

async function cmdLogin(tok, api) {
  if (!tok.startsWith('ldt_')) throw new CliError('That does not look like a Yotta Gaming token (they start with ldt_).', { code: 'AUTH_INVALID' });
  process.env.YOTTA_GAMING_TOKEN = tok;
  const me = await call(api, '/api/dev/me');
  saveToken(tok, api);
  return { ok: true, status: 'approved', login: me.login, api, saved: CRED_FILE };
}

const wait = ms => new Promise(r => setTimeout(r, ms));

/**
 * Sign-in with a click: asks for a code, shows the address where a person approves it, and saves the
 * token once they have. Waits up to `patience` ms. What it waits for is kept in a file, so a caller
 * that can't wait (an agent) gets the address back now and calls again after the click.
 */
async function browserLogin(api, { label, patience = 0, onStart = () => {} }) {
  let p = null;
  try { p = JSON.parse(readFileSync(PENDING_FILE, 'utf8')); } catch { /* none */ }
  if (!p || p.api !== api || p.expires < Date.now() + 5000) {
    const r = await call(api, '/api/dev/connect', { method: 'POST', body: { label }, auth: false });
    p = { api, device: r.device, code: r.code, url: r.url, expires: Date.now() + r.expiresIn * 1000 };
    mkdirSync(dirname(PENDING_FILE), { recursive: true });
    writeFileSync(PENDING_FILE, JSON.stringify(p), { mode: 0o600 });
  }
  onStart(p);
  const until = Math.min(p.expires, Date.now() + patience);
  for (;;) {
    let r;
    try { r = await call(api, '/api/dev/connect/token', { method: 'POST', body: { device: p.device }, auth: false }); } catch (err) {
      if (err.code !== 'LOGIN_EXPIRED') throw err;
      rmSync(PENDING_FILE, { force: true });
      throw new CliError('The sign-in was turned down, or it expired. Start again for a new code.', { code: 'LOGIN_EXPIRED' });
    }
    if (r.status === 'approved') {
      saveToken(r.token, api);
      rmSync(PENDING_FILE, { force: true });
      return { ok: true, status: 'approved', login: r.login, api, saved: CRED_FILE,
        ...(env('TOKEN') ? { next: 'YOTTA_GAMING_TOKEN is set too, and it is used instead of this sign-in. Remove it to use this one.' } : {}) };
    }
    if (Date.now() + 3000 > until) return { ok: true, status: 'waiting', url: p.url, code: p.code,
      next: `Ask your person to open ${p.url} , check that it shows ${p.code}, and approve. Then sign in again to finish.` };
    await wait(3000);
  }
}

function openBrowser(url) {
  const [cmd, a] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, a, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* they can open it themselves */ }
}

/** Publishing on every push: links the game to its GitHub repository and writes the workflow. */
async function cmdGithub(dir, { api, repo }) {
  const root = resolve(dir);
  const git = (...a) => { try { return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  repo ??= git('remote', 'get-url', 'origin').match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1];
  if (!repo) throw new CliError('No GitHub repository found. Push the project to GitHub first, or name it with --repo owner/name.', { code: 'REPO_MISSING' });
  const manifestPath = findManifest(root);
  if (!manifestPath) throw new CliError(`No yotta-gaming.json in ${dir}. Run this in the project's folder.`, { code: 'MANIFEST_MISSING' });
  const top = git('rev-parse', '--show-toplevel');
  if (top && relative(resolve(top), root) && existsSync(resolve(top))) {
    const sub = relative(resolve(top), root);
    if (!sub.startsWith('..')) throw new CliError(`The game is in "${sub}" inside its repository. Copy the workflow from ${DEFAULT_API}/autopublish and set its working-directory.`, { code: 'REPO_SUBFOLDER' });
  }
  const { id } = JSON.parse(readFileSync(manifestPath, 'utf8'));
  await call(api, `/api/dev/games/${encodeURIComponent(id)}/repo`, { method: 'POST', body: { repo } });
  const file = resolve(root, '.github', 'workflows', 'yotta-gaming.yml');
  const wrote = !existsSync(file);
  if (wrote) {
    let pkg = null;
    try { pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')); } catch { /* plain files */ }
    const branch = git('symbolic-ref', '--short', 'HEAD');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, workflow({ branch: /^[\w./-]+$/.test(branch) ? branch : 'main', pkg, lock: existsSync(resolve(root, 'package-lock.json')) }));
  }
  return { ok: true, game: id, repo, workflow: relative(process.cwd(), file), wrote,
    next: `${wrote ? 'Check the build steps in the workflow, then commit and push it.' : 'The workflow file was already there and was left alone.'} Every push then publishes ${id}. No token or secret is needed.` };
}

function workflow({ branch, pkg, lock }) {
  const vite = pkg && /\bvite\b/.test(pkg.scripts?.build ?? '');
  const build = !pkg?.scripts?.build ? '' : `      - run: npm ${lock ? 'ci' : 'install'}
      - run: npm run build${vite ? ' -- --base ./' : ''}
`;
  return `# Publishes the game on Yotta Gaming on every push. Made by \`npx yotta-gaming github\`.
# No secret is needed: GitHub vouches for this repository, which is linked to the game.
name: Publish on Yotta Gaming
on:
  push:
    branches: [${branch}]
  workflow_dispatch:
permissions:
  contents: read
  id-token: write
concurrency: yotta-gaming
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with:
          node-version: 24
${build}      # "${build ? 'dist' : 'game'}" is the folder with the built game${build ? '' : ': index.html and its files. Change it to yours'}.
      - run: npx -y yotta-gaming@${VERSION} publish ${build ? 'dist' : 'game'} --bump
`;
}

// --- output -------------------------------------------------------------------------------

function printHuman(cmd, r) {
  const out = s => process.stdout.write(s + '\n');
  if (cmd === 'validate') {
    out(r.ok ? `✓ ${r.game} v${r.version}: ${r.files} files, ${(r.bytes / 1048576).toFixed(1)} MB, manifest ${r.manifest}` : '✗ Problems:');
  } else if (cmd === 'publish' || cmd === 'status') {
    out(`${r.game} v${r.version} · build ${r.id} · ${r.status}`);
    if (r.storeUrl) out(`Live: ${r.storeUrl}`);
    if (r.previewUrl) out(`Preview (standalone): ${r.previewUrl}`);
    if (r.next) out(r.next);
  } else if (cmd === 'games') {
    for (const g of r.games) {
      out(`${g.id}  ${g.title}${g.approved ? '' : '  (first release not approved yet)'}`);
      for (const b of g.builds.slice(0, 5)) out(`   v${b.version.padEnd(10)} ${b.status.padEnd(9)} ${b.id}  by ${b.createdBy}`);
    }
    if (!r.games.length) out('No games yet. `yotta-gaming publish <dir>` registers one.');
  } else if (cmd === 'login') {
    out(r.status === 'approved' ? `✓ Signed in as ${r.login}. You can publish now.` : `Open ${r.url}\nCheck that it shows ${r.code}, and approve.\nThen run \`npx yotta-gaming login\` again.`);
    if (r.status === 'approved' && r.next) out(r.next);
  } else if (cmd === 'github') {
    out(`✓ ${r.game} publishes from ${r.repo}`);
    out(`  ${r.workflow}${r.wrote ? ' written' : ''}`);
    out(r.next);
  } else out(JSON.stringify(r, null, 2));
  for (const p of r.problems ?? []) out(`  ${p.code}  ${p.path ? `${p.path}: ` : ''}${p.message}`);
  for (const h of r.hints ?? []) out(`  hint: ${h}`);
}

// --- MCP server (stdio, newline-delimited JSON-RPC) -------------------------------------

const TOOLS = [
  { name: 'yotta_gaming_manifest_reference', description: 'How to publish a game on Yotta Gaming: the yotta-gaming.json JSON Schema, the SDK calls, the publishing rules, and the store art to make (wide, tall, square, logo; no words on pictures). Read this first.', inputSchema: { type: 'object', properties: {} } },
  { name: 'yotta_gaming_init', description: 'Write a starter yotta-gaming.json in a folder (the project root). Fails if one exists.', inputSchema: { type: 'object', properties: { dir: { type: 'string', description: 'Project folder (default: current directory)' } } } },
  { name: 'yotta_gaming_validate', description: 'Check a built game folder and its yotta-gaming.json with the same rules the server uses. Returns problems with codes and paths. Uploads nothing.', inputSchema: { type: 'object', properties: { dir: { type: 'string', description: 'Built game folder, e.g. dist' } }, required: ['dir'] } },
  { name: 'yotta_gaming_login', description: 'Sign in so you can publish, with no token to copy. Returns an address and a code: show both to your person, who approves in a browser. Call it again after they say it is done, and it finishes. Only needed when a tool answers AUTH_REQUIRED.', inputSchema: { type: 'object', properties: {} } },
  { name: 'yotta_gaming_publish', description: 'Upload a built game folder to Yotta Gaming and publish it. A person at Yotta Gaming reviews a new game before it goes live, and its updates until the game is trusted. Every publish needs a new version: raise "version" in yotta-gaming.json, or pass bump.', inputSchema: { type: 'object', properties: { dir: { type: 'string' }, bump: { type: 'boolean', description: 'true = use the next free version if this one was already published' }, publish: { type: 'boolean', description: 'false = upload and check only (default true)' } }, required: ['dir'] } },
  { name: 'yotta_gaming_setup_github', description: 'Make a game publish automatically on every push to GitHub: links the project\'s GitHub repository to the game and writes .github/workflows/yotta-gaming.yml. No token or secret needed. Publish the game once first.', inputSchema: { type: 'object', properties: { dir: { type: 'string', description: 'Project folder with yotta-gaming.json (default: current directory)' }, repo: { type: 'string', description: 'owner/name, if it is not the origin remote' } } } },
  { name: 'yotta_gaming_build_status', description: 'Status, problems and preview URL of a build.', inputSchema: { type: 'object', properties: { build: { type: 'string' } }, required: ['build'] } },
  { name: 'yotta_gaming_list_games', description: 'Your games and their recent builds.', inputSchema: { type: 'object', properties: {} } },
  { name: 'yotta_gaming_rollback', description: 'Make an earlier (previously live) build of a game live again.', inputSchema: { type: 'object', properties: { game: { type: 'string' }, build: { type: 'string' } }, required: ['game', 'build'] } },
];

/**
 * An agent's folder argument must be inside the folder the MCP server was started in, so a
 * prompt-injected agent can't be talked into uploading something like ~/.ssh as a "game".
 */
function agentDir(dir) {
  const d = dir ?? '.';
  if (!inside(process.cwd(), d)) throw new CliError(`"${d}" is outside ${process.cwd()}; the MCP server only works on folders inside the one it was started in.`, { code: 'DIR_OUTSIDE_PROJECT' });
  return d;
}

let client = 'coding agent'; // what the MCP client calls itself, shown to the person who approves
async function runTool(name, a, api) {
  name = String(name).replace(/^lumen_gaming_/, 'yotta_gaming_'); // the tools' names before 0.6.0
  if (['yotta_gaming_init', 'yotta_gaming_validate', 'yotta_gaming_publish', 'yotta_gaming_setup_github'].includes(name)) a = { ...a, dir: agentDir(a.dir) };
  switch (name) {
    case 'yotta_gaming_manifest_reference': {
      const guide = readFileSync(join(HERE, '..', 'public', 'llms.txt'), 'utf8');
      return `${guide}\n\n## yotta-gaming.json JSON Schema\n\n${readFileSync(SCHEMA_FILE, 'utf8')}`;
    }
    case 'yotta_gaming_init': return cmdInit(a.dir);
    case 'yotta_gaming_validate': return cmdValidate(a.dir);
    case 'yotta_gaming_publish': return cmdPublish(a.dir, { api, publish: a.publish !== false, bump: a.bump === true });
    case 'yotta_gaming_login': return browserLogin(api, { label: client, patience: 20000 });
    case 'yotta_gaming_setup_github': return cmdGithub(a.dir, { api, repo: a.repo });
    case 'yotta_gaming_build_status': return call(api, `/api/dev/builds/${encodeURIComponent(a.build)}`);
    case 'yotta_gaming_list_games': return call(api, '/api/dev/games');
    case 'yotta_gaming_rollback': return call(api, `/api/dev/games/${encodeURIComponent(a.game)}/rollback`, { method: 'POST', body: { build: a.build } });
    default: throw new CliError(`unknown tool ${name}`);
  }
}

function mcp(api) {
  const write = msg => process.stdout.write(JSON.stringify(msg) + '\n');
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    const reply = result => id !== undefined && write({ jsonrpc: '2.0', id, result });
    try {
      if (method === 'initialize') {
        if (params?.clientInfo?.name) client = String(params.clientInfo.name);
        reply({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'yotta-gaming', version: VERSION },
          instructions: 'Publishes browser games to Yotta Gaming. Call yotta_gaming_manifest_reference first, then yotta_gaming_validate, then yotta_gaming_publish. If a tool answers AUTH_REQUIRED, call yotta_gaming_login. To publish on every push, call yotta_gaming_setup_github.' });
      } else if (method === 'tools/list') reply({ tools: TOOLS });
      else if (method === 'tools/call') {
        try {
          const r = await runTool(params.name, params.arguments ?? {}, api);
          reply({ content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 2) }] });
        } catch (err) {
          reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: err.message, code: err.code, problems: err.problems }, null, 2) }] });
        }
      } else if (method === 'ping') reply({});
      else if (id !== undefined && !method?.startsWith('notifications/')) write({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
    } catch (err) {
      if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
    }
  });
}

// --- main ---------------------------------------------------------------------------------

const { _: [cmd, ...rest], flags } = args(process.argv.slice(2));
const api = apiBase(flags);
const log = flags.json ? () => {} : s => process.stderr.write(s + '\n');

try {
  let r;
  switch (flags.version ? 'version' : cmd) {
    case 'init': r = cmdInit(rest[0]); break;
    case 'validate': r = await cmdValidate(rest[0] ?? 'dist'); break;
    case 'login':
      r = rest[0] ? await cmdLogin(rest[0], api) : await browserLogin(api, { label: 'command line', patience: flags.json || flags['no-wait'] ? 0 : 600000,
        onStart: p => { if (flags.json || flags['no-wait']) return; log(`Open ${p.url}\nCheck that it shows ${p.code}, and approve. Waiting…`); if (process.stdout.isTTY) openBrowser(p.url); } });
      break;
    case 'github': r = await cmdGithub(rest[0] ?? '.', { api, repo: flags.repo }); break;
    case 'publish': r = await cmdPublish(rest[0] ?? 'dist', { api, publish: !flags['no-publish'], bump: !!flags.bump, log }); break;
    case 'status': r = await call(api, `/api/dev/builds/${encodeURIComponent(rest[0] ?? '')}`); break;
    case 'games': r = await call(api, '/api/dev/games'); break;
    case 'rollback': r = await call(api, `/api/dev/games/${encodeURIComponent(rest[0])}/rollback`, { method: 'POST', body: { build: rest[1] } }); break;
    case 'mcp': mcp(api); break;
    case 'version': case '-v': process.stdout.write(VERSION + '\n'); break;
    default:
      process.stdout.write(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1).filter((l, i, a) => a.slice(0, i + 1).every(x => x.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
  }
  if (r) {
    if (flags.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    else printHuman(cmd, r);
    if (r.problems?.length && r.ok === false) process.exitCode = 1;
  }
} catch (err) {
  if (flags.json) process.stdout.write(JSON.stringify({ error: err.message, code: err.code, problems: err.problems }, null, 2) + '\n');
  else {
    process.stderr.write(`✗ ${err.message}\n`);
    for (const p of err.problems ?? []) process.stderr.write(`  ${p.code}  ${p.path ? `${p.path}: ` : ''}${p.message}\n`);
  }
  process.exitCode = 1;
}
