// yotta-gaming.json: the manifest every published game carries at the root of its bundle.
// Shared by the API (server/src/worker.js) and the CLI (cli/yotta-gaming.mjs), so a developer or
// an agent gets exactly the same problems locally as the server would report.
// The JSON Schema for editors and agents is schema/yotta-gaming.schema.json; keep the two in step.

/** What the manifest file may be called; the second is its name before December 2026. */
export const MANIFEST_NAMES = ['yotta-gaming.json', 'lumen-gaming.json'];
/** The path of the manifest in a list of files ({ path }), or undefined. */
export const manifestFile = files => MANIFEST_NAMES.find(n => files.some(f => f?.path === n));

export const LIMITS = {
  bundleBytes: 100 * 1024 * 1024,
  fileBytes: 25 * 1024 * 1024,     // Cloudflare's per-asset limit
  files: 2000,
  screenshots: 8,
  screenshotBytes: 2 * 1024 * 1024,
  clipBytes: 8 * 1024 * 1024,
  roomPlayers: 8,                  // most players a multiplayer room can hold
};

const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const ACH_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BOARD_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;   // no ':' — daily boards add ':<date>'
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,20})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const INPUTS = ['keyboard', 'mouse', 'gamepad', 'touch'];
const ART_STYLES = ['pixel', 'neon', 'plain'];
const IMAGE = /\.(jpe?g|png|webp)$/i;
const CLIP = /\.mp4$/i;
const SAFE_IMAGE_PATH = /^(\.\/)?[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
/** images.* pictures: wide 16:9 key art, tall 3:4 box art, square 1:1 tiles, logo with transparency. */
export const IMAGE_SHAPES = ['wide', 'tall', 'square', 'logo'];

/**
 * Checks a manifest object. Returns a list of problems: [{ code, path, message }].
 * Empty list = valid. `files` (optional) is the bundle's file list, to check paths it names.
 */
export function validateManifest(m, files = null) {
  const problems = [];
  const bad = (path, message, code = 'MANIFEST_INVALID') => problems.push({ code, path, message });
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    bad('', 'yotta-gaming.json must be a JSON object');
    return problems;
  }
  const str = (path, v, { min = 1, max, re, required = true } = {}) => {
    if (v === undefined || v === null) { if (required) bad(path, 'is required'); return; }
    if (typeof v !== 'string') return bad(path, 'must be a string');
    if (v.length < min || v.length > max) return bad(path, `must be ${min}–${max} characters`);
    if (re && !re.test(v)) bad(path, `has an invalid format (expected ${re})`);
  };
  const arr = (path, v, max, each, required = false) => {
    if (v === undefined) { if (required) bad(path, 'is required'); return; }
    if (!Array.isArray(v)) return bad(path, 'must be an array');
    if (v.length > max) bad(path, `has more than ${max} items`);
    v.slice(0, max).forEach((x, i) => each(`${path}[${i}]`, x));
  };
  const known = new Set(['$schema', 'id', 'title', 'tagline', 'developer', 'version', 'released', 'entry', 'tags', 'art', 'sessionMinutes',
    'input', 'description', 'features', 'controls', 'achievements', 'leaderboards', 'multiplayer', 'updates', 'screenshots', 'clip', 'cover', 'images']);
  for (const k of Object.keys(m)) if (!known.has(k)) bad(k, 'is not a known field', 'MANIFEST_UNKNOWN_FIELD');

  str('id', m.id, { min: 3, max: 40, re: SLUG });
  str('title', m.title, { max: 60 });
  str('tagline', m.tagline, { max: 140 });
  str('developer', m.developer, { max: 60, required: false });
  str('version', m.version, { max: 40, re: VERSION });
  str('released', m.released, { max: 10, re: DATE, required: false });
  str('entry', m.entry, { max: 200, required: false });
  arr('tags', m.tags, 10, (p, t) => str(p, t, { max: 24 }));
  if (m.art !== undefined) {
    if (typeof m.art !== 'object' || !m.art) bad('art', 'must be an object');
    else {
      if (m.art.style !== undefined && !ART_STYLES.includes(m.art.style)) bad('art.style', `must be one of ${ART_STYLES.join(', ')}`);
      for (const c of ['from', 'to', 'accent']) str(`art.${c}`, m.art[c], { max: 7, re: COLOR, required: false });
    }
  }
  if (m.sessionMinutes !== undefined) {
    const s = m.sessionMinutes;
    if (!Array.isArray(s) || s.length !== 2 || !s.every(n => Number.isInteger(n) && n >= 1 && n <= 600) || s[0] > s[1]) {
      bad('sessionMinutes', 'must be [min, max] whole minutes, 1–600, min <= max');
    }
  }
  arr('input', m.input, 4, (p, x) => { if (!INPUTS.includes(x)) bad(p, `must be one of ${INPUTS.join(', ')}`); });
  arr('description', m.description, 10, (p, x) => str(p, x, { max: 1500 }));
  arr('features', m.features, 12, (p, x) => str(p, x, { max: 200 }));
  arr('controls', m.controls, 30, (p, x) => {
    if (!Array.isArray(x) || x.length !== 2) return bad(p, 'must be ["key", "what it does"]');
    str(`${p}[0]`, x[0], { max: 40 });
    str(`${p}[1]`, x[1], { max: 120 });
  });
  const seen = new Set();
  arr('achievements', m.achievements, 100, (p, a) => {
    if (!a || typeof a !== 'object') return bad(p, 'must be an object');
    str(`${p}.id`, a.id, { max: 63, re: ACH_ID });
    if (seen.has(a.id)) bad(`${p}.id`, `duplicate id "${a.id}"`);
    seen.add(a.id);
    str(`${p}.name`, a.name, { max: 60 });
    str(`${p}.description`, a.description, { max: 200 });
  });
  const boards = new Set();
  arr('leaderboards', m.leaderboards, 10, (p, b) => {
    if (!b || typeof b !== 'object') return bad(p, 'must be an object');
    str(`${p}.id`, b.id, { max: 32, re: BOARD_ID });
    if (boards.has(b.id)) bad(`${p}.id`, `duplicate id "${b.id}"`);
    boards.add(b.id);
    str(`${p}.name`, b.name, { max: 40 });
    for (const f of ['daily', 'lowerIsBetter']) if (b[f] !== undefined && typeof b[f] !== 'boolean') bad(`${p}.${f}`, 'must be true or false');
    // The highest and lowest scores the game can really produce: anything outside is refused.
    for (const f of ['minScore', 'maxScore']) if (b[f] !== undefined && !(typeof b[f] === 'number' && Number.isFinite(b[f]))) bad(`${p}.${f}`, 'must be a number');
    if (typeof b.minScore === 'number' && typeof b.maxScore === 'number' && b.minScore > b.maxScore) bad(`${p}.minScore`, 'must not be above maxScore');
  });
  if (m.multiplayer !== undefined) {
    // Online rooms (see server/src/rooms.js): players join by room code or invite link.
    const mp = m.multiplayer;
    if (!mp || typeof mp !== 'object' || Array.isArray(mp)) bad('multiplayer', 'must be an object');
    else {
      for (const k of Object.keys(mp)) if (k !== 'maxPlayers') bad(`multiplayer.${k}`, 'is not a known field', 'MANIFEST_UNKNOWN_FIELD');
      if (!Number.isInteger(mp.maxPlayers) || mp.maxPlayers < 2 || mp.maxPlayers > LIMITS.roomPlayers) bad('multiplayer.maxPlayers', `must be a whole number, 2–${LIMITS.roomPlayers}`);
    }
  }
  arr('updates', m.updates, 50, (p, u) => {
    if (!u || typeof u !== 'object') return bad(p, 'must be an object');
    str(`${p}.version`, u.version, { max: 40 });
    str(`${p}.date`, u.date, { max: 10, re: DATE });
    str(`${p}.title`, u.title, { max: 80 });
    arr(`${p}.notes`, u.notes, 20, (q, n) => str(q, n, { max: 300 }));
  });
  const image = (p, s, re = IMAGE, kinds = '.jpg, .png or .webp') => {
    str(p, s, { max: 200 });
    if (typeof s === 'string' && !re.test(s)) bad(p, `must be a ${kinds} file`);
    // The store puts these paths into HTML and CSS: nothing that could break out of them.
    if (typeof s === 'string' && !SAFE_IMAGE_PATH.test(s)) bad(p, 'paths may only use letters, numbers, ".", "_", "-" and "/"');
    if (files && typeof s === 'string' && !files.some(f => f.path === cleanPath(s))) bad(p, `file "${s}" is not in the bundle`, 'MANIFEST_MISSING_FILE');
  };
  arr('screenshots', m.screenshots, LIMITS.screenshots, (p, s) => image(p, s));
  if (m.clip !== undefined) image('clip', m.clip, CLIP, '.mp4');
  if (m.cover !== undefined) image('cover', m.cover);
  // Store art in the shapes the store shows (see IMAGE_SHAPES), plus a logo and a focal point.
  if (m.images !== undefined) {
    const im = m.images;
    if (!im || typeof im !== 'object' || Array.isArray(im)) bad('images', 'must be an object');
    else {
      for (const k of Object.keys(im)) if (![...IMAGE_SHAPES, 'focus'].includes(k)) bad(`images.${k}`, 'is not a known field', 'MANIFEST_UNKNOWN_FIELD');
      for (const k of IMAGE_SHAPES) if (im[k] !== undefined) image(`images.${k}`, im[k]);
      if (im.logo !== undefined && typeof im.logo === 'string' && !/\.(png|webp)$/i.test(im.logo)) bad('images.logo', 'must be a .png or .webp with a transparent background');
      const f = im.focus;
      if (f !== undefined && !(f && typeof f === 'object' && !Array.isArray(f) && Object.keys(f).every(k => k === 'x' || k === 'y')
        && ['x', 'y'].every(k => typeof f[k] === 'number' && f[k] >= 0 && f[k] <= 1))) bad('images.focus', 'must be { "x": 0–1, "y": 0–1 }');
    }
  }
  if (files) {
    const entry = cleanPath(m.entry ?? 'index.html');
    if (!files.some(f => f.path === entry)) bad('entry', `entry file "${entry}" is not in the bundle`, 'MANIFEST_MISSING_FILE');
  }
  return problems;
}

/** Images the store shows from a build (cover first, then screenshots), as listed in its manifest. */
export const storeImages = m => [
  ...(typeof m?.cover === 'string' ? [m.cover] : []),
  ...IMAGE_SHAPES.map(k => m?.images?.[k]).filter(v => typeof v === 'string'),
  ...(Array.isArray(m?.screenshots) ? m.screenshots : []),
];

/** Everything the store page shows from a build: its images and its gameplay clip. */
export const storeFiles = m => [...storeImages(m), ...(typeof m?.clip === 'string' ? [m.clip] : [])];

/** Normalises a bundle path ("./a/b.js" -> "a/b.js"); returns null for anything unsafe. */
export function cleanPath(p) {
  if (typeof p !== 'string') return null;
  const s = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s.length > 300 || s.startsWith('/') || s.split('/').some(part => part === '..' || part === '' || part.startsWith('.'))
    || /[\u0000-\u001f]/.test(s)) return null;
  return s;
}

/** Problems with a bundle's file list: [{ path, size }]. */
export function validateFiles(files) {
  const problems = [];
  if (!Array.isArray(files) || !files.length) return [{ code: 'BUNDLE_EMPTY', path: '', message: 'the bundle has no files' }];
  if (files.length > LIMITS.files) problems.push({ code: 'BUNDLE_TOO_MANY_FILES', path: '', message: `more than ${LIMITS.files} files` });
  let total = 0;
  const seen = new Set();
  for (const f of files) {
    const p = cleanPath(f?.path);
    if (!p || p !== f.path) { problems.push({ code: 'BUNDLE_BAD_PATH', path: String(f?.path), message: 'paths must be relative, without "..", hidden files or backslashes' }); continue; }
    if (seen.has(p)) problems.push({ code: 'BUNDLE_DUPLICATE', path: p, message: 'listed twice' });
    seen.add(p);
    if (!Number.isInteger(f.size) || f.size < 0) problems.push({ code: 'BUNDLE_BAD_SIZE', path: p, message: 'size must be a whole number of bytes' });
    else if (f.size > LIMITS.fileBytes) problems.push({ code: 'BUNDLE_FILE_TOO_BIG', path: p, message: `over ${LIMITS.fileBytes / 1048576} MB` });
    total += f.size || 0;
  }
  if (total > LIMITS.bundleBytes) problems.push({ code: 'BUNDLE_TOO_BIG', path: '', message: `over ${LIMITS.bundleBytes / 1048576} MB in total` });
  if (!manifestFile(files)) problems.push({ code: 'MANIFEST_MISSING', path: 'yotta-gaming.json', message: 'the bundle needs a yotta-gaming.json at its root' });
  return problems;
}

/** Content type by extension, for serving game files. */
export function contentType(path) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return ({
    html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
    wasm: 'application/wasm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif',
    mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm',
    glb: 'model/gltf-binary', gltf: 'model/gltf+json', bin: 'application/octet-stream', ktx2: 'image/ktx2', hdr: 'application/octet-stream',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain; charset=utf-8',
  })[ext] ?? 'application/octet-stream';
}
