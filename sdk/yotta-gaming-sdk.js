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
 *   const open = await YottaGaming.multiplayer.quickJoin();    // or: an open room with whoever is playing
 *   room.code; room.me; room.host; room.isHost; room.players;  // seats are small numbers: 1, 2, 3…
 *   room.send({ x, y });                                       // to everyone else (or room.send(data, seat))
 *   room.on('message', (data, fromSeat) => …);                 // also 'join', 'leave', 'host', 'state', 'close'
 *   room.setState({ level: 2 });                               // shared; players who join later get it too
 *   room.invite();                                             // opens Yotta Gaming's invite panel: a link anyone can join with, and your friends
 *   room.leave();
 * Standalone, rooms work between tabs of the same browser, which is handy while developing.
 *
 * On Yotta Gaming, games run on their own origin, so the SDK also forwards the overlay hotkeys
 * (Shift+Tab, F2) to the store and takes screenshots of the game's canvas when asked.
 * Importing the SDK is enough for those two; they start on their own inside Yotta Gaming.
 *
 * Clips work the same way: when the player presses Clip (F8), the SDK films the game's biggest canvas
 * with its Web Audio sound and hands the video to the store, where they trim and share it. Nothing is
 * filmed until the player asks. Import the SDK before you create an AudioContext, so clips have sound.
 */

const VERSION = 1;
const HANDSHAKE_TIMEOUT_MS = 1500;
const HANDSHAKE_TIMEOUT_STORE_MS = 20000; // when only Yotta Gaming can be the page around the game
const TICK_MS = 30;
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
  } else if (d.type === 'clip-start') {
    clips.start(!!d.replay).then(
      r => send({ type: 'clip-started', reqId: d.reqId, ...r }),
      err => send({ type: 'clip-started', reqId: d.reqId, error: String(err.message ?? err) }),
    );
  } else if (d.type === 'clip-take') {
    clips.take().then(
      r => send({ type: 'clip', reqId: d.reqId, ...r }),
      err => send({ type: 'clip', reqId: d.reqId, error: String(err.message ?? err) }),
    );
  } else if (d.type === 'clip-off') {
    clips.stop();
  } else if (d.type === 'reply' && pending.has(d.reqId)) {
    pending.get(d.reqId)(d.data ?? null);
    pending.delete(d.reqId);
  } else if (d.type === 'room') {
    if (currentRoom && currentRoom.code === d.code) currentRoom._event(d.event);
  } else if (d.type === 'pause' || d.type === 'resume') {
    clips.pause(d.type === 'pause');
    pauseListeners.forEach(fn => fn(d.type === 'pause'));
  }
}

// The store can't see keys pressed inside a game on another origin, so we pass on its hotkeys.
function forwardHotkeys(e) {
  const key = e.key === 'Tab' && e.shiftKey ? 'overlay' : e.key === 'F2' ? 'screenshot' : e.key === 'F8' && clips.supported ? 'clip' : null;
  if (!key) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) send({ type: 'hotkey', key });
}

const biggestCanvas = () => [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];

/**
 * Screenshot of the biggest canvas as a JPEG Blob. WebGL clears its buffer after each frame,
 * so we read it inside requestAnimationFrame, right after the game has drawn.
 */
function captureCanvas(maxWidth = 1600) {
  return new Promise((resolve, reject) => {
    const canvas = biggestCanvas();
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

// --- clips ----------------------------------------------------------------------------------
//
// The game's sound: whatever is connected to an AudioContext's speakers. connect() is wrapped only to
// remember those nodes; the sound itself is untouched. While filming they also feed the clip.

const speakers = new Map(); // AudioNode, held weakly -> nothing kept alive
let tap = null;             // node -> connects it to the clip, while filming

function watchAudio() {
  const Node = window.AudioNode;
  if (!Node || !window.AudioDestinationNode) return;
  const { connect, disconnect } = Node.prototype;
  const live = d => d instanceof AudioDestinationNode && !(window.OfflineAudioContext && d.context instanceof OfflineAudioContext);
  const refs = new WeakMap();
  Node.prototype.connect = function (to, ...rest) {
    const out = connect.call(this, to, ...rest);
    try {
      if (live(to)) {
        if (!refs.has(this)) {
          if (speakers.size > 500) for (const r of speakers.keys()) if (!r.deref()) speakers.delete(r);
          refs.set(this, new WeakRef(this));
        }
        speakers.set(refs.get(this), true);
        tap?.add(this);
      }
    } catch { /* never break the game's sound */ }
    return out;
  };
  Node.prototype.disconnect = function (...args) {
    const out = disconnect.apply(this, args);
    try {
      if (refs.has(this) && (!args.length || typeof args[0] === 'number' || live(args[0]))) {
        speakers.delete(refs.get(this));
        tap?.remove(this);
      }
    } catch { /* same */ }
    return out;
  };
}

/** Mixes every AudioContext the game uses into one track. */
async function openTap() {
  const Ctx = window.AudioContext;
  if (!Ctx) return null;
  const mix = new Ctx();
  // Without a running context the track never delivers, and could hold the video up.
  if (mix.state !== 'running') await Promise.race([mix.resume().catch(() => {}), new Promise(r => setTimeout(r, 400))]);
  if (mix.state !== 'running') { mix.close().catch(() => {}); return null; }
  const out = mix.createMediaStreamDestination();
  // A track nothing plays into never delivers, and the recorder then waits for it and writes nothing
  // at all. Constant silence keeps it going while the game is quiet.
  const silence = mix.createConstantSource();
  silence.offset.value = 0;
  silence.connect(out);
  silence.start();
  const inputs = new Map(); // the game's context -> its stream node
  const t = {
    track: out.stream.getAudioTracks()[0],
    add(node) {
      let d = inputs.get(node.context);
      if (!d) {
        d = node.context.createMediaStreamDestination();
        inputs.set(node.context, d);
        mix.createMediaStreamSource(d.stream).connect(out);
      }
      node.connect(d);
    },
    remove(node) {
      const d = inputs.get(node.context);
      if (d) try { node.disconnect(d); } catch { /* wasn't connected */ }
    },
    close() {
      for (const r of speakers.keys()) { const n = r.deref(); if (n) t.remove(n); }
      mix.close().catch(() => {});
    },
  };
  for (const r of speakers.keys()) { const n = r.deref(); if (n) try { t.add(n); } catch { /* a closed context */ } }
  return t;
}

const CLIP_FPS = 30;
const CLIP_MAX = 60;     // seconds a clip the player starts can last
const REPLAY_PART = 30;  // instant replay: two recordings half a part out of step, so 15 to 30 seconds are ready
const CLIP_SIDE = 1920;  // longest side

const clips = {
  supported: inFrame && typeof MediaRecorder !== 'undefined' && !!window.HTMLCanvasElement?.prototype.captureStream,
  on: null,

  get mime() {
    const webm = ['video/webm;codecs=vp8,opus', 'video/webm'];
    const mp4 = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4'];
    const apple = /Apple/.test(navigator.vendor ?? '');
    return (apple ? [...mp4, ...webm] : [...webm, ...mp4]).find(m => MediaRecorder.isTypeSupported(m)) ?? '';
  },

  /** replay: keep the last seconds ready instead of filming one clip from now. */
  async start(replay) {
    clips.stop();
    if (!clips.supported) throw new Error("This browser can't record video");
    const src = biggestCanvas();
    if (!src?.width || !src.height) throw new Error('This game has no picture to record yet');
    const k = Math.min(1, CLIP_SIDE / Math.max(src.width, src.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(src.width * k / 2) * 2;
    cv.height = Math.round(src.height * k / 2) * 2;
    const c = { replay, cv, ctx: cv.getContext('2d', { alpha: false }), parts: [], paused: false, last: 0 };
    clips.on = c;
    const sound = await openTap();
    if (clips.on !== c) { sound?.close(); throw new Error('Recording was stopped'); }
    c.stream = cv.captureStream(CLIP_FPS);
    if (sound) { tap = c.tap = sound; c.stream.addTrack(sound.track); }
    c.onhide = () => clips._hold();
    document.addEventListener('visibilitychange', c.onhide);
    clips._loop(c);
    return { replay, sound: !!sound, max: replay ? REPLAY_PART : CLIP_MAX };
  },

  _begin() {
    const c = clips.on;
    const part = { ms: 0, chunks: [] };
    part.rec = new MediaRecorder(c.stream, { mimeType: clips.mime, videoBitsPerSecond: 10e6, audioBitsPerSecond: 160e3 });
    part.rec.ondataavailable = e => { if (e.data.size) part.chunks.push(e.data); };
    part.rec.start(1000);
    if (clips._held(c)) part.rec.pause();
    c.parts.push(part);
  },
  _drop(part) {
    part.rec.ondataavailable = null;
    if (part.rec.state !== 'inactive') part.rec.stop();
  },
  _held: c => c.paused || document.hidden,
  /** Nothing is filmed while the game is paused or its tab is hidden. */
  _hold() {
    const c = clips.on;
    if (!c) return;
    const held = clips._held(c);
    for (const { rec } of c.parts) {
      if (held && rec.state === 'recording') rec.pause();
      else if (!held && rec.state === 'paused') rec.resume();
    }
  },
  pause(p) {
    if (!clips.on) return;
    clips.on.paused = p;
    clips._hold();
  },

  /**
   * Copies the game's canvas each frame. The next frame is asked for from a message, after the game
   * has asked for its own, so ours always runs after the game has drawn (WebGL clears its picture
   * once it is on screen).
   */
  _loop(c) {
    const { port1, port2 } = new MessageChannel();
    c.port = port2;
    const next = () => port2.postMessage(0);
    port1.onmessage = () => requestAnimationFrame(now => {
      if (clips.on !== c) return;
      let dt = now - c.last;
      if (dt >= 1000 / CLIP_FPS - 4) {
        c.last = now;
        if (!clips._held(c)) {
          try { clips._draw(c); } catch { /* a frame lost */ }
          if (!c.begun) { c.begun = true; dt = 0; clips._begin(); clips._draw(c); } // so a clip never opens on nothing
          for (const p of c.parts) p.ms += Math.min(dt, 1000);
          clips._turn(c);
        }
      }
      next();
    });
    next();
  },
  _draw(c) {
    const src = c.src?.isConnected ? c.src : biggestCanvas();
    if (!src?.width || !src.height) return;
    if (c.src !== src) {
      c.src = src;
      c.flat = null;
      // A 2D canvas can be see-through; put the page's colour behind it. A WebGL one is left as it
      // was: if the game skipped a frame it reads as empty, and the last picture should stay.
      try { if (src.getContext('2d')) c.flat = getComputedStyle(document.body).backgroundColor; } catch { /* drawn by a worker */ }
    }
    const { cv, ctx } = c;
    const k = Math.min(cv.width / src.width, cv.height / src.height);
    let w = src.width * k, h = src.height * k;
    if (cv.width - w < 3) w = cv.width;
    if (cv.height - h < 3) h = cv.height;
    if (c.shape !== `${src.width}x${src.height}`) { // resized while filming: letterbox it
      c.shape = `${src.width}x${src.height}`;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cv.width, cv.height);
    }
    const x = (cv.width - w) / 2, y = (cv.height - h) / 2;
    if (c.flat) { ctx.fillStyle = '#000'; ctx.fillRect(x, y, w, h); ctx.fillStyle = c.flat; ctx.fillRect(x, y, w, h); }
    ctx.drawImage(src, x, y, w, h);
  },
  /** Instant replay: start the second recording half a part in, and replace each when it is full. */
  _turn(c) {
    if (!c.replay || !c.parts.length) return; // none: a clip is being taken this moment
    if (c.parts.length === 1 && c.parts[0].ms >= REPLAY_PART * 500) clips._begin();
    else if (c.parts[0].ms >= REPLAY_PART * 1000) { clips._drop(c.parts.shift()); }
  },

  /** The clip so far. Instant replay starts over and keeps going; otherwise filming ends. */
  async take() {
    const c = clips.on;
    const part = c?.parts[0];
    if (!part || part.ms < 1000) throw new Error('Nothing recorded yet. Try again in a few seconds');
    c.parts.shift();
    await new Promise((res, rej) => {
      part.rec.onstop = res;
      part.rec.onerror = () => rej(new Error('The recording failed'));
      part.rec.stop();
    });
    const blob = new Blob(part.chunks, { type: part.rec.mimeType.split(';')[0] });
    const sound = !!c.tap;
    if (clips.on === c) {
      if (!c.replay) clips.stop();
      else if (!c.parts.length) clips._begin();
    }
    if (!blob.size) throw new Error('The recording came out empty');
    return { blob, seconds: part.ms / 1000, sound };
  },

  stop() {
    const c = clips.on;
    if (!c) return;
    clips.on = null;
    c.parts.forEach(clips._drop);
    c.port?.close();
    c.stream?.getTracks().forEach(t => t.stop());
    c.tap?.close();
    if (tap === c.tap) tap = null;
    if (c.onhide) document.removeEventListener('visibilitychange', c.onhide);
  },
};
if (clips.supported) watchAudio();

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
    /** True for an open room (quickJoin): strangers can come in. */
    this.public = !!welcome.public;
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
  /** On Yotta Gaming: opens the invite panel, with a link that lets anyone who has it in, and your friends. A room's code alone lets in only friends, unless the room is open. Resolves with the room code. */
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
function localRoom(code, isPublic = false) {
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
      room = new Room(code, { you: seat, host: seat, players, state: oldestState ?? {}, public: isPublic }, {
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
  /**
   * Quick join: puts the player in an open room with a free seat, or opens one, so strangers play
   * together. Expect players to come and go at any time. Rejects like join().
   */
  async quickJoin() {
    await YottaGaming.init();
    currentRoom?.leave();
    return platformInfo ? platformRoom('room-quick') : localRoom('QUCKK', true); // standalone: one room for every tab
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
      // 'hello' says nothing about the player, so it is safe to send before we know who the parent is.
      window.parent.postMessage({ lumenGaming: VERSION, type: 'hello', clips: clips.supported }, '*');
      // Yotta Gaming's game host runs games in an opaque origin, inside the store's page only, so an answer
      // is coming, however slow the computer. Anywhere else (a preview frame) the wait is short.
      const limit = globalThis.origin === 'null' ? HANDSHAKE_TIMEOUT_STORE_MS : HANDSHAKE_TIMEOUT_MS;
      // Counted in turns this page got, not by the clock: while a game is busy loading, the answer can be
      // here already and unread, and time that passed that way says nothing about whether one comes.
      let waited = 0;
      const wait = () => {
        if (platformInfo) resolve(platformInfo);
        else if (waited > limit) { queue.length = 0; resolve({ platform: false }); }
        else { waited += TICK_MS; setTimeout(wait, TICK_MS); }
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
