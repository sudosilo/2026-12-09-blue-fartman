const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const W = 15, H = 13, TICK = 0.05, MAXP = 4;
const DIRS = { u: [0, -1], d: [0, 1], l: [-1, 0], r: [1, 0] };
const SPAWNS = [[1, 1], [13, 11], [13, 1], [1, 11]];

let redis = null;
const mem = { solo: new Map(), wins: new Map(), infinite: new Map() };
if (process.env.REDIS_URL) {
  const { createClient } = require('redis');
  redis = createClient({ url: process.env.REDIS_URL });
  redis.on('error', e => console.log('redis', e.message));
  redis.connect().then(() => console.log('redis connected')).catch(e => { console.log('redis fail', e.message); redis = null; });
}
const KSOLO = 'fartman:solo', KWINS = 'fartman:wins', KINF = 'fartman:infinite';
function cleanName(n) { return String(n || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 12); }
async function saveSolo(name, score, key, map) {
  key = key || KSOLO; map = map || mem.solo;
  if (redis) return redis.zAdd(key, { score, value: name }, { GT: true });
  if ((map.get(name) || 0) < score) map.set(name, score);
}
async function addWin(name) {
  if (redis) return redis.zIncrBy(KWINS, 1, name);
  mem.wins.set(name, (mem.wins.get(name) || 0) + 1);
}
async function top(key, map) {
  if (redis) {
    const r = await redis.zRangeWithScores(key, 0, 9, { REV: true });
    return r.map(x => ({ name: x.value, score: x.score }));
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, score]) => ({ name, score }));
}
async function rankOf(name, key, map) {
  key = key || KSOLO; map = map || mem.solo;
  if (redis) { const r = await redis.zRevRank(key, name); return r === null ? null : r + 1; }
  const list = [...map.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
  const i = list.indexOf(name); return i < 0 ? null : i + 1;
}

const srv = http.createServer(async (req, res) => {
  const hdr = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, hdr); return res.end(); }
    if (req.url.startsWith('/scores') && req.method === 'GET') {
      const out = { solo: await top(KSOLO, mem.solo), infinite: await top(KINF, mem.infinite), wins: await top(KWINS, mem.wins) };
      res.writeHead(200, hdr); return res.end(JSON.stringify(out));
    }
    if (req.url.startsWith('/scores') && req.method === 'POST') {
      let body = '';
      req.on('data', d => { body += d; if (body.length > 2000) req.destroy(); });
      req.on('end', async () => {
        try {
          const m = JSON.parse(body);
          const name = cleanName(m.name), score = Math.floor(+m.score);
          if (!name || !(score > 0) || score > 10000000) { res.writeHead(400, hdr); return res.end('{"ok":false}'); }
          const inf = m.mode === 'infinite';
          const key = inf ? KINF : KSOLO, map = inf ? mem.infinite : mem.solo;
          await saveSolo(name, score, key, map);
          res.writeHead(200, hdr); res.end(JSON.stringify({ ok: true, rank: await rankOf(name, key, map) }));
        } catch (e) { res.writeHead(400, hdr); res.end('{"ok":false}'); }
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
    res.end('fartman server ok');
  } catch (e) { res.writeHead(500, hdr); res.end('{"ok":false}'); }
});
const wss = new WebSocketServer({ server: srv });
const rooms = new Map();

function code() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  let c;
  do { c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; } while (rooms.has(c));
  return c;
}
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function newRound(room) {
  const grid = [], hidden = [], items = [];
  const safe = new Set();
  for (const [sx, sy] of SPAWNS) {
    safe.add(sx + ',' + sy);
    for (const k in DIRS) safe.add((sx + DIRS[k][0]) + ',' + (sy + DIRS[k][1]));
  }
  const crates = [];
  for (let y = 0; y < H; y++) {
    grid.push([]); hidden.push([]); items.push([]);
    for (let x = 0; x < W; x++) {
      let t = 0;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1 || (x % 2 === 0 && y % 2 === 0)) t = 1;
      else if (!safe.has(x + ',' + y) && Math.random() < 0.72) { t = 2; crates.push([x, y]); }
      grid[y].push(t); hidden[y].push(null); items[y].push(null);
    }
  }
  shuffle(crates);
  const pool = ['B', 'C', 'S'];
  const n = Math.floor(crates.length * 0.3);
  for (let i = 0; i < n; i++) { const [x, y] = crates[i]; hidden[y][x] = pool[i % 3]; }
  room.g = { grid, hidden, items, bombs: [], flames: [] };
  room.players = [];
  for (const c of room.clients.values()) {
    const [x, y] = SPAWNS[c.slot];
    room.players.push({ slot: c.slot, x, y, tx: x, ty: y, t: 0, moving: false, face: 'd', speed: 4.2, maxBombs: 1, range: 2, alive: true, dead: 0 });
  }
  room.phase = 'play';
  room.winner = -1;
  room.timer = 0;
}

function open(g, x, y) {
  if (x < 0 || y < 0 || x >= W || y >= H) return false;
  if (g.grid[y][x]) return false;
  if (g.bombs.some(b => b.x === x && b.y === y)) return false;
  return true;
}
function cellOf(e) { if (!e.moving) return [e.x, e.y]; return e.t < 0.5 ? [e.x, e.y] : [e.tx, e.ty]; }
function flameAt(g, x, y) { return g.flames.some(f => f.x === x && f.y === y); }

function explode(room, b) {
  const g = room.g;
  const i = g.bombs.indexOf(b); if (i < 0) return;
  g.bombs.splice(i, 1);
  g.flames.push({ x: b.x, y: b.y, t: 0.6 });
  for (const k in DIRS) {
    const [dx, dy] = DIRS[k];
    for (let s = 1; s <= b.range; s++) {
      const nx = b.x + dx * s, ny = b.y + dy * s;
      const t = g.grid[ny][nx];
      if (t === 1) break;
      if (t === 2) {
        g.grid[ny][nx] = 0;
        g.flames.push({ x: nx, y: ny, t: 0.6 });
        if (g.hidden[ny][nx]) { g.items[ny][nx] = g.hidden[ny][nx]; g.hidden[ny][nx] = null; }
        break;
      }
      g.flames.push({ x: nx, y: ny, t: 0.6 });
      g.items[ny][nx] = null;
      const ob = g.bombs.find(o => o.x === nx && o.y === ny);
      if (ob) ob.timer = Math.min(ob.timer, 0.05);
    }
  }
  room.events.push('boom');
}

function step(room) {
  if (room.phase === 'end') {
    room.timer -= TICK;
    if (room.timer <= 0) {
      if (room.clients.size >= 2) newRound(room); else room.phase = 'lobby';
    }
    return;
  }
  if (room.phase !== 'play') return;
  const g = room.g;
  for (const b of g.bombs.slice()) { b.timer -= TICK; if (b.timer <= 0) explode(room, b); }
  for (const f of g.flames) f.t -= TICK;
  g.flames = g.flames.filter(f => f.t > 0);

  for (const p of room.players) {
    const c = [...room.clients.values()].find(c => c.slot === p.slot);
    if (!p.alive) continue;
    if (p.dead) { p.dead -= TICK; if (p.dead <= 0) { p.alive = false; p.dead = 0; } continue; }
    if (!c) { p.dead = 0.6; continue; }
    if (c.bomb) {
      c.bomb = false;
      const [cx, cy] = cellOf(p);
      if (!g.bombs.some(b => b.x === cx && b.y === cy) && g.bombs.filter(b => b.own === p.slot).length < p.maxBombs) {
        g.bombs.push({ x: cx, y: cy, timer: 2.3, range: p.range, own: p.slot });
        room.events.push('drop');
      }
    }
    if (p.moving) {
      p.t += TICK * p.speed;
      if (p.t >= 1) {
        p.x = p.tx; p.y = p.ty; p.t = 0; p.moving = false;
        const it = g.items[p.y][p.x];
        if (it) {
          if (it === 'B') p.maxBombs++;
          if (it === 'C') p.range++;
          if (it === 'S') p.speed = Math.min(7, p.speed + 0.6);
          g.items[p.y][p.x] = null;
          room.events.push('pick');
        }
      }
    }
    if (!p.moving && c.dir) {
      const [dx, dy] = DIRS[c.dir];
      p.face = c.dir;
      if (open(g, p.x + dx, p.y + dy)) { p.tx = p.x + dx; p.ty = p.y + dy; p.moving = true; p.t = 0; }
    }
    const [px, py] = cellOf(p);
    if (flameAt(g, px, py)) { p.dead = 1.2; room.events.push('die'); }
  }
  const standing = room.players.filter(p => p.alive && !p.dead);
  const total = room.players.length;
  if ((total >= 2 && standing.length <= 1) || (total < 2 && standing.length === 0)) {
    if (room.players.every(p => !p.dead)) {
      room.winner = standing.length === 1 ? standing[0].slot : -1;
      if (room.winner >= 0) {
        room.wins[room.winner] = (room.wins[room.winner] || 0) + 1;
        const wc = [...room.clients.values()].find(c => c.slot === room.winner);
        if (wc && wc.name) addWin(wc.name).catch(() => {});
      }
      room.phase = 'end';
      room.timer = 3.5;
      room.events.push('end');
    }
  }
}

function snapshot(room) {
  const msg = { t: 's', room: room.code, ph: room.phase, win: room.winner, wins: room.wins, slots: [...room.clients.values()].map(c => c.slot), names: Object.fromEntries([...room.clients.values()].map(c => [c.slot, c.name || ''])), ev: room.events };
  if (room.g) {
    const g = room.g;
    msg.grid = g.grid.map(r => r.join('')).join('');
    const it = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (g.items[y][x]) it.push([x, y, g.items[y][x]]);
    msg.items = it;
    msg.bombs = g.bombs.map(b => [b.x, b.y, +b.timer.toFixed(2)]);
    msg.flames = g.flames.map(f => [f.x, f.y, +f.t.toFixed(2)]);
    msg.pl = room.players.map(p => [p.slot, p.x, p.y, p.tx, p.ty, +p.t.toFixed(3), p.moving ? 1 : 0, p.face, p.speed, p.alive ? 1 : 0, +p.dead.toFixed(2)]);
  }
  room.events = [];
  return JSON.stringify(msg);
}

function send(ws, o) { if (ws.readyState === 1) ws.send(typeof o === 'string' ? o : JSON.stringify(o)); }

wss.on('connection', ws => {
  let room = null, me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'join') {
      let r;
      if (m.room) {
        r = rooms.get(String(m.room).toUpperCase().trim());
        if (!r) return send(ws, { t: 'err', m: 'No room with that code' });
        if (r.clients.size >= MAXP) return send(ws, { t: 'err', m: 'Room is full' });
      } else {
        r = { code: code(), clients: new Map(), phase: 'lobby', events: [], wins: [0, 0, 0, 0], winner: -1, g: null, players: [] };
        rooms.set(r.code, r);
      }
      const used = new Set([...r.clients.values()].map(c => c.slot));
      let slot = 0; while (used.has(slot)) slot++;
      me = { ws, slot, dir: null, bomb: false, name: cleanName(m.name) };
      r.clients.set(ws, me);
      room = r;
      send(ws, { t: 'joined', room: r.code, slot });
      return;
    }
    if (!room || !me) return;
    if (m.t === 'in') me.dir = DIRS[m.d] ? m.d : null;
    if (m.t === 'b') me.bomb = true;
    if (m.t === 'start' && room.phase === 'lobby' && room.clients.size >= 2) newRound(room);
  });
  ws.on('close', () => {
    if (!room) return;
    room.clients.delete(ws);
    if (room.clients.size === 0) rooms.delete(room.code);
  });
});

setInterval(() => {
  for (const room of rooms.values()) {
    step(room);
    const s = snapshot(room);
    for (const c of room.clients.values()) send(c.ws, s);
  }
}, TICK * 1000);

setInterval(() => {
  for (const c of wss.clients) { if (c.readyState === 1) c.ping(); }
}, 20000);

srv.listen(PORT, () => console.log('fartman server on ' + PORT));
