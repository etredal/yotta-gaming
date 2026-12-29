/**
 * Yotta Gaming SDK — a tiny bridge between a game and the Yotta Gaming platform.
 *
 * The platform runs each game in an iframe; the SDK talks to it over postMessage.
 * When the game runs on its own (not inside Yotta Gaming), every call still works:
 * saves and scores fall back to localStorage and achievements are ignored.
 *
 *   import YottaGaming from './yotta-gaming-sdk.js';
 *   const { platform } = await YottaGaming.init();
 *   YottaGaming.unlock('first-win');
 *   await YottaGaming.save('progress', { level: 3 });
 *   const progress = await YottaGaming.load('progress');
 *   const { rank, isBest } = await YottaGaming.submitScore(1200);       // board "score"
 *   const top = await YottaGaming.getLeaderboard('score', { period: 'week', scope: 'friends' });
 *   const { date, seed } = YottaGaming.daily();                          // same for everyone today
 *   YottaGaming.onPause(paused => game.paused = paused);                 // overlay opened/closed
 *
 * Multiplayer (games whose manifest has "multiplayer": { "maxPlayers": n }):
 *   const room = await YottaGaming.multiplayer.create();      // or .join('K7QFD'), or .join(multiplayer.invite)
 *   room.code; room.me; room.host; room.isHost; room.players;  // seats are small numbers: 1, 2, 3…
 *   room.send({ x, y });                                       // to everyone else (or room.send(data, seat))
 *   room.on('message', (data, fromSeat) => …);                 // also 'join', 'leave', 'host', 'state', 'close'
 *   room.setState({ level: 2 });                               // shared; players who join later get it too
 *   room.invite();                                             // opens Yotta Gaming's invite-your-friends panel
 *   room.leave();
 * Standalone, rooms work between tabs of the same browser, which is handy while developing.
 *
 * On Yotta Gaming, games run on their own origin, so the SDK also forwards the overlay hotkeys
 * (Shift+Tab, F2) to the store and takes screenshots of the game's canvas when asked.
 * Importing the SDK is enough for those two; they start on their own inside Yotta Gaming.
 */

const VERSION = 1;
const HANDSHAKE_TIMEOUT_MS = 1500;
const inFrame = typeof window !== 'undefined' && window.parent !== window;

let parentOrigin = null; // learned from the platform's welcome message
let platformInfo = null; // { platform: true, gameId, user } once connected
let initPromise = null;
let seq = 0;
const pending = new Map();
const queue = [];
const pauseListeners = new Set();
let currentRoom = null;

function send(msg) {
  if (!parentOrigin) { queue.push(msg); return; }
  window.parent.postMessage({ lumenGaming: VERSION, ...msg }, parentOrigin === 'null' ? '*' : parentOrigin);
}

function onMessage(e) {
  if (e.source !== window.parent) return;
  const d = e.data;
  if (!d || d.lumenGaming !== VERSION) return;
  if (d.type === 'welcome') {
    parentOrigin = e.origin;
    platformInfo = { platform: true, gameId: d.gameId, user: d.user, invite: d.invite ?? null };
    while (queue.length) send(queue.shift());
    window.addEventListener('keydown', forwardHotkeys, true);
  } else if (d.type === 'capture') {
    captureCanvas(d.maxWidth).then(
      blob => send({ type: 'captured', reqId: d.reqId, blob }),
      err => send({ type: 'captured', reqId: d.reqId, error: String(err.message ?? err) }),
    );
  } else if (d.type === 'reply' && pending.has(d.reqId)) {
    pending.get(d.reqId)(d.data ?? null);
    pending.delete(d.reqId);
  } else if (d.type === 'room') {
    if (currentRoom && currentRoom.code === d.code) currentRoom._event(d.event);
  } else if (d.type === 'pause' || d.type === 'resume') {
    pauseListeners.forEach(fn => fn(d.type === 'pause'));
  }
}

// The store can't see keys pressed inside a game on another origin, so we pass on its two hotkeys.
function forwardHotkeys(e) {
  const key = e.key === 'Tab' && e.shiftKey ? 'overlay' : e.key === 'F2' ? 'screenshot' : null;
  if (!key) return;
  e.preventDefault();
  e.stopPropagation();
  send({ type: 'hotkey', key });
}

/**
 * Screenshot of the biggest canvas as a JPEG Blob. WebGL clears its buffer after each frame,
 * so we read it inside requestAnimationFrame, right after the game has drawn.
 */
function captureCanvas(maxWidth = 1600) {
  return new Promise((resolve, reject) => {
    const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!canvas) return reject(new Error('No canvas to capture'));
    requestAnimationFrame(() => {
      try {
        const scale = Math.min(1, maxWidth / canvas.width);
        const out = document.createElement('canvas');
        out.width = Math.round(canvas.width * scale);
        out.height = Math.round(canvas.height * scale);
        const ctx = out.getContext('2d');
        ctx.imageSmoothingEnabled = scale < 1; // keep pixel art crisp at 1:1
        ctx.drawImage(canvas, 0, 0, out.width, out.height);
        out.toBlob(b => (b ? resolve(b) : reject(new Error('Capture failed'))), 'image/jpeg', 0.9);
      } catch (e) { reject(e); }
    });
  });
}

function request(type, payload) {
  return new Promise(resolve => {
    const reqId = ++seq;
    pending.set(reqId, resolve);
    send({ type, reqId, ...payload });
  });
}

// --- standalone fallbacks ---
const localKey = key => `lumen-gaming-local:${location.pathname}:${key}`;
const localGet = key => { try { return JSON.parse(localStorage.getItem(localKey(key))); } catch { return null; } };
const localSet = (key, v) => { try { localStorage.setItem(localKey(key), JSON.stringify(v)); } catch { /* full */ } };

function todayString(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function hash(str) { // FNV-1a, 32-bit
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

// --- multiplayer -------------------------------------------------------------------------

const ROOM_CODE = /^[A-HJ-NP-Z2-9]{5}$/;

/** A multiplayer room. Yotta Gaming relays everything through its servers; standalone, a BroadcastChannel. */
class Room {
  constructor(code, welcome, transport) {
    this.code = code;
    this.me = welcome.you;
    this.host = welcome.host;
    this.state = { ...(welcome.state ?? {}) };
    this.local = transport.local;
    this._players = new Map(welcome.players.map(p => [p.seat, p]));
    this._t = transport;
    this._on = new Map();
    this.open = true;
  }
  /** Everyone in the room, you included, by seat: [{ seat, name }]. */
  get players() { return [...this._players.values()].sort((a, b) => a.seat - b.seat); }
  /** True for the player who has been in the room longest: a natural referee. */
  get isHost() { return this.host === this.me; }
  /** Listen for 'message' (data, seat), 'join' (player), 'leave' (player), 'host' (seat), 'state' (patch, seat), 'close' (reason). */
  on(event, fn) {
    if (!this._on.has(event)) this._on.set(event, new Set());
    this._on.get(event).add(fn);
    return () => this._on.get(event)?.delete(fn);
  }
  _emit(event, ...args) { this._on.get(event)?.forEach(fn => { try { fn(...args); } catch (e) { console.error(e); } }); }
  /** Send JSON-serialisable data to everyone else, or to one seat. Keep it small and at most ~30 a second. */
  send(data, to) { if (this.open) this._t.send({ t: 'msg', data, ...(to ? { to } : {}) }); }
  /** Merge keys into the room's shared state (null deletes a key). Everyone gets a 'state' event, you too. */
  setState(patch) { if (this.open) this._t.send({ t: 'state', patch }); }
  /** On Yotta Gaming: opens the panel for inviting friends (only friends can join). Resolves with the room code. */
  async invite() { if (!this.local) send({ type: 'room-invite' }); return this.code; }
  leave() {
    if (!this.open) return;
    this._t.leave();
    this._event({ t: 'closed', reason: 'left' });
  }
  _event(m) {
    if (m.t === 'join') { this._players.set(m.player.seat, m.player); this._emit('join', m.player); }
    else if (m.t === 'leave') {
      const p = this._players.get(m.seat) ?? { seat: m.seat, name: 'Player' };
      this._players.delete(m.seat);
      const hostChanged = m.host !== this.host;
      this.host = m.host;
      this._emit('leave', p);
      if (hostChanged) this._emit('host', this.host);
    } else if (m.t === 'msg') this._emit('message', m.data, m.from);
    else if (m.t === 'state') {
      for (const [k, v] of Object.entries(m.patch ?? {})) { if (v === null) delete this.state[k]; else this.state[k] = v; }
      this._emit('state', m.patch, m.from);
    } else if (m.t === 'error') this._emit('error', m);
    else if (m.t === 'closed') {
      if (!this.open) return;
      this.open = false;
      if (currentRoom === this) currentRoom = null;
      this._emit('close', m.reason ?? 'closed');
    }
  }
}

/** Through Yotta Gaming: the store holds the socket, we post to it. */
function platformRoom(kind, code) {
  return request(kind, code ? { code } : {}).then(r => {
    if (!r || r.error) throw new Error(r?.error ?? 'Could not join the room');
    currentRoom = new Room(r.code, r, {
      local: false,
      send: m => send({ type: 'room-send', m }),
      leave: () => send({ type: 'room-leave' }),
    });
    return currentRoom;
  });
}

/** Standalone: a room shared by this browser's tabs, so a game can be tried without Yotta Gaming. */
function localRoom(code) {
  const ch = new BroadcastChannel(`lumen-gaming-room:${location.pathname}:${code}`);
  const id = Math.random().toString(36).slice(2);
  const at = Date.now() + Math.random();
  const others = new Map(); // id -> { seat, name, at }
  let room = null;
  const hostOf = () => [...others.values(), { seat: room.me, at }].sort((a, b) => a.at - b.at)[0].seat;
  return new Promise(resolve => {
    let oldestState = null, oldestAt = Infinity;
    ch.onmessage = ({ data: d }) => {
      if (d.k === 'here' && d.to === id) {
        others.set(d.id, { seat: d.seat, name: d.name, at: d.at });
        if (d.at < oldestAt) { oldestAt = d.at; oldestState = d.state; }
      }
      if (!room) return;
      if (d.k === 'hello') ch.postMessage({ k: 'here', to: d.id, id, seat: room.me, name: `Player ${room.me}`, at, state: room.state });
      else if (d.k === 'join') { others.set(d.id, { seat: d.seat, name: d.name, at: d.at }); room._event({ t: 'join', player: { seat: d.seat, name: d.name } }); }
      else if (d.k === 'bye' && others.has(d.id)) {
        const seat = others.get(d.id).seat;
        others.delete(d.id);
        room._event({ t: 'leave', seat, host: hostOf() });
      } else if (d.k === 'msg' && (!d.to || d.to === room.me)) room._event({ t: 'msg', from: d.from, data: d.data });
      else if (d.k === 'state') room._event({ t: 'state', from: d.from, patch: d.patch });
    };
    ch.postMessage({ k: 'hello', id });
    setTimeout(() => {
      const taken = new Set([...others.values()].map(o => o.seat));
      let seat = 1;
      while (taken.has(seat)) seat++;
      const name = `Player ${seat}`;
      const players = [...[...others.values()].map(o => ({ seat: o.seat, name: o.name })), { seat, name }];
      const bye = () => ch.postMessage({ k: 'bye', id });
      room = new Room(code, { you: seat, host: seat, players, state: oldestState ?? {} }, {
        local: true,
        send: m => {
          if (m.t === 'msg') ch.postMessage({ k: 'msg', from: seat, to: m.to, data: m.data });
          else { ch.postMessage({ k: 'state', from: seat, patch: m.patch }); room._event({ t: 'state', from: seat, patch: m.patch }); }
        },
        leave: () => { bye(); removeEventListener('pagehide', bye); ch.close(); },
      });
      room.host = hostOf();
      addEventListener('pagehide', bye);
      ch.postMessage({ k: 'join', id, seat, name, at });
      currentRoom = room;
      resolve(room);
    }, 250);
  });
}

const multiplayer = {
  /** The room code this player was invited to (from an invite link), or null. */
  get invite() {
    if (platformInfo) return platformInfo.invite;
    const m = /(?:^|[#&?])room=([A-Za-z0-9]{5})/.exec(location.hash + location.search);
    return m && ROOM_CODE.test(m[1].toUpperCase()) ? m[1].toUpperCase() : null;
  },
  /** The room you're in, or null. */
  get room() { return currentRoom; },
  /** Make a new room and join it. */
  async create() {
    await YottaGaming.init();
    currentRoom?.leave();
    if (platformInfo) return platformRoom('room-create');
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return localRoom(Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''));
  },
  /** Join a room by its code. Rejects with an Error whose message can be shown (room full, offline…). */
  async join(code) {
    await YottaGaming.init();
    code = String(code ?? '').trim().toUpperCase();
    if (!ROOM_CODE.test(code)) throw new Error('Room codes are 5 letters and numbers');
    currentRoom?.leave();
    return platformInfo ? platformRoom('room-join', code) : localRoom(code);
  },
};

const YottaGaming = {
  /** Online rooms: see the top of this file. */
  multiplayer,

  /** Connect to the platform. Resolves with { platform: boolean, gameId?, user? }. */
  init() {
    if (initPromise) return initPromise;
    initPromise = new Promise(resolve => {
      if (!inFrame) { resolve({ platform: false }); return; }
      window.addEventListener('message', onMessage);
      // 'hello' carries no data, so it is safe to send before we know who the parent is.
      window.parent.postMessage({ lumenGaming: VERSION, type: 'hello' }, '*');
      const started = Date.now();
      const wait = () => {
        if (platformInfo) resolve(platformInfo);
        else if (Date.now() - started > HANDSHAKE_TIMEOUT_MS) { queue.length = 0; resolve({ platform: false }); }
        else setTimeout(wait, 30);
      };
      wait();
    });
    return initPromise;
  },

  /** True once connected to Yotta Gaming. */
  get connected() { return !!platformInfo; },

  /** The player's display name ("Player" when standalone). */
  get playerName() { return platformInfo?.user?.name ?? 'Player'; },

  /** Unlock an achievement declared in the game's manifest. */
  async unlock(id) {
    await YottaGaming.init();
    if (platformInfo) send({ type: 'achievement', id: String(id) });
  },

  /** Store a JSON-serialisable value. Cloud save on Yotta Gaming, localStorage elsewhere. */
  async save(key, value) {
    await YottaGaming.init();
    if (platformInfo) return request('save', { key: String(key), value });
    localSet(key, value);
    return { ok: true };
  },

  /** Load a value stored with save(); resolves to null when missing. */
  async load(key) {
    await YottaGaming.init();
    if (platformInfo) return request('load', { key: String(key) });
    return localGet(key);
  },

  /**
   * The keys this player has saved for this game (with a value other than null), newest copy from
   * the server first, like load(). Lets a game find every save even if its own index of them was
   * overwritten. Resolves to null when the platform can't say (an older Yotta Gaming).
   */
  async keys() {
    await YottaGaming.init();
    if (platformInfo) {
      return Promise.race([request('keys', {}), new Promise(r => setTimeout(() => r(null), 5000))])
        .then(k => (Array.isArray(k) ? k : null));
    }
    const prefix = localKey('');
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(prefix) && localStorage.getItem(k) !== 'null') out.push(k.slice(prefix.length));
      }
    } catch { /* no storage */ }
    return out;
  },

  /**
   * Submit a score to a leaderboard declared in the manifest (default board "score").
   * Resolves with { rank, best, isBest }.
   */
  async submitScore(score, board = 'score') {
    await YottaGaming.init();
    if (platformInfo) return request('score', { board: String(board), score: Number(score) });
    const key = `scores:${board}`;
    const list = [...(localGet(key) ?? []), Number(score)].sort((a, b) => b - a).slice(0, 10);
    localSet(key, list);
    return { rank: list.indexOf(Number(score)) + 1, best: list[0], isBest: list[0] === Number(score) };
  },

  /** Top scores: [{ name, score, at }]. period: 'all' | 'week'. */
  /** scope 'friends' = you and your Yotta Gaming friends (needs Yotta Gaming online; otherwise this device's scores). */
  async getLeaderboard(board = 'score', { period = 'all', limit = 10, scope = 'all' } = {}) {
    await YottaGaming.init();
    if (platformInfo) return request('leaderboard', { board: String(board), period, limit, scope });
    return (localGet(`scores:${board}`) ?? []).slice(0, limit).map(score => ({ name: 'You', score, at: null }));
  },

  /** Today's challenge: the same date and seed for every player. */
  daily(salt = '') {
    const date = todayString();
    return { date, seed: hash(`${date}:${platformInfo?.gameId ?? location.pathname}:${salt}`) };
  },

  /** A seeded random number generator (mulberry32) for daily runs: rng() -> [0, 1). */
  rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  },

  /** Called with true when the Yotta Gaming overlay opens and false when it closes. */
  onPause(fn) {
    pauseListeners.add(fn);
    return () => pauseListeners.delete(fn);
  },
};

// Inside Yotta Gaming, connect straight away so hotkeys and screenshots work even before the game
// makes its first call.
if (inFrame) YottaGaming.init();

export default YottaGaming;
