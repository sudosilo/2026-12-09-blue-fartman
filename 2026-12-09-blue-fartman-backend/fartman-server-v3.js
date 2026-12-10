const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const TICK = 0.05, MAXP = 4;
const DIRS = { u: [0, -1], d: [0, 1], l: [-1, 0], r: [1, 0] };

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
const SIZES = { small: [11, 9], normal: [15, 13], big: [21, 17], huge: [27, 21] };
const FLIP = { u: 'd', d: 'u', l: 'r', r: 'l' };
const ITEMS = [['B', 22], ['C', 22], ['S', 14], ['K', 9], ['H', 7], ['G', 7], ['P', 7], ['X', 8]];
function pickItem() { let t = 0; for (const w of ITEMS) t += w[1]; let r = Math.random() * t; for (const [k, v] of ITEMS) { r -= v; if (r < 0) return k; } return 'B'; }

function code() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  let c;
  do { c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; } while (rooms.has(c));
  return c;
}
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function spawns(W, H) { return [[1, 1], [W - 2, H - 2], [W - 2, 1], [1, H - 2]]; }
function members(room) { return [...room.clients.values()]; }

function newRound(room) {
  const [W, H] = SIZES[room.size] || SIZES.normal;
  const SP = spawns(W, H);
  const grid = [], hidden = [], items = [];
  const safe = new Set();
  for (const [sx, sy] of SP) {
    safe.add(sx + ',' + sy);
    for (const k in DIRS) safe.add((sx + DIRS[k][0]) + ',' + (sy + DIRS[k][1]));
  }
  const crates = [];
  for (let y = 0; y < H; y++) {
    grid.push([]); hidden.push([]); items.push([]);
    for (let x = 0; x < W; x++) {
      let t = 0;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1 || (x % 2 === 0 && y % 2 === 0)) t = 1;
      else if (!safe.has(x + ',' + y) && Math.random() < 0.7) { t = 2; crates.push([x, y]); }
      grid[y].push(t); hidden[y].push(null); items[y].push(null);
    }
  }
  shuffle(crates);
  const n = Math.floor(crates.length * 0.3);
  for (let i = 0; i < n; i++) { const [x, y] = crates[i]; hidden[y][x] = pickItem(); }
  room.g = { W, H, grid, hidden, items, bombs: [], flames: [] };
  room.players = [];
  for (const c of members(room)) {
    const [x, y] = SP[c.slot];
    room.players.push({ slot: c.slot, x, y, tx: x, ty: y, t: 0, moving: false, face: 'd', speed: 4.2, maxBombs: 1, range: 2, alive: true, dead: 0, kick: false, pierce: false, shield: 0, ghost: 0, curse: 0 });
  }
  room.phase = 'play';
  room.winner = -1;
  room.timer = 0;
}

function cellT(g, x, y) { if (x < 0 || y < 0 || x >= g.W || y >= g.H) return 1; return g.grid[y][x]; }
function bombAt(g, x, y) { return g.bombs.find(b => b.x === x && b.y === y); }
function open(g, x, y) { return !cellT(g, x, y) && !bombAt(g, x, y); }
function popen(g, p, x, y) {
  const t = cellT(g, x, y);
  if (t === 1) return false;
  if (t === 2 && !(p.ghost > 0 || cellT(g, p.x, p.y) === 2)) return false;
  return !bombAt(g, x, y);
}
function cellOf(e) { if (!e.moving) return [e.x, e.y]; return e.t < 0.5 ? [e.x, e.y] : [e.tx, e.ty]; }
function flameAt(g, x, y) { return g.flames.some(f => f.x === x && f.y === y); }

function blastCells(g, b, out) {
  out.add(b.x + ',' + b.y);
  for (const k in DIRS) {
    const [dx, dy] = DIRS[k];
    for (let s = 1; s <= b.range; s++) {
      const nx = b.x + dx * s, ny = b.y + dy * s;
      const t = cellT(g, nx, ny);
      if (t === 1) break;
      out.add(nx + ',' + ny);
      if (t === 2 && !b.pierce) break;
    }
  }
  return out;
}

function explode(room, b) {
  const g = room.g;
  const i = g.bombs.indexOf(b); if (i < 0) return;
  g.bombs.splice(i, 1);
  g.flames.push({ x: b.x, y: b.y, t: 0.6 });
  for (const k in DIRS) {
    const [dx, dy] = DIRS[k];
    for (let s = 1; s <= b.range; s++) {
      const nx = b.x + dx * s, ny = b.y + dy * s;
      const t = cellT(g, nx, ny);
      if (t === 1) break;
      if (t === 2) {
        g.grid[ny][nx] = 0;
        g.flames.push({ x: nx, y: ny, t: 0.6 });
        if (g.hidden[ny][nx]) { g.items[ny][nx] = g.hidden[ny][nx]; g.hidden[ny][nx] = null; }
        if (b.pierce) continue;
        break;
      }
      g.flames.push({ x: nx, y: ny, t: 0.6 });
      g.items[ny][nx] = null;
      const ob = bombAt(g, nx, ny);
      if (ob) ob.timer = Math.min(ob.timer, 0.05);
    }
  }
  room.events.push('boom');
}

function dangerTimes(g) {
  const m = new Map();
  for (const b of g.bombs) {
    const cells = blastCells(g, b, new Set());
    for (const k of cells) m.set(k, Math.min(m.has(k) ? m.get(k) : 99, b.timer));
  }
  for (const f of g.flames) m.set(f.x + ',' + f.y, 0);
  return m;
}
function dangerSet(g, extra) {
  const d = new Set();
  for (const b of g.bombs) blastCells(g, b, d);
  if (extra) blastCells(g, extra, d);
  for (const f of g.flames) d.add(f.x + ',' + f.y);
  return d;
}
function bfs(g, sx, sy, passable) {
  const prev = new Map(), q = [[sx, sy]], seen = new Set([sx + ',' + sy]);
  const order = [];
  while (q.length) {
    const [x, y] = q.shift();
    order.push([x, y]);
    for (const k in DIRS) {
      const nx = x + DIRS[k][0], ny = y + DIRS[k][1], key = nx + ',' + ny;
      if (seen.has(key) || !passable(nx, ny)) continue;
      seen.add(key); prev.set(key, [x, y, k]); q.push([nx, ny]);
    }
  }
  return { order, prev };
}
function firstStep(prev, sx, sy, tx, ty) {
  let key = tx + ',' + ty, step = null;
  while (prev.has(key)) {
    const [px, py, k] = prev.get(key);
    step = k;
    if (px === sx && py === sy) return step;
    key = px + ',' + py;
  }
  return step;
}

function botThink(room, c, p) {
  const g = room.g;
  c.dir = null; c.bomb = false;
  if (p.moving || !p.alive || p.dead) return;
  const danger = dangerSet(g);
  const here = p.x + ',' + p.y;
  const walk = (x, y) => open(g, x, y);
  if (danger.has(here)) {
    const dt = dangerTimes(g);
    const stepTime = 1 / p.speed;
    const { order, prev } = bfs(g, p.x, p.y, (x, y) => walk(x, y) && (!dt.has(x + ',' + y) || dt.get(x + ',' + y) > stepTime * 1.6 + 0.15));
    const safe = order.find(([x, y]) => !danger.has(x + ',' + y));
    if (safe) c.dir = firstStep(prev, p.x, p.y, safe[0], safe[1]);
    else c.dir = Object.keys(DIRS)[Math.floor(Math.random() * 4)];
    return;
  }
  const others = room.players.filter(o => o !== p && o.alive && !o.dead);
  const mine = g.bombs.filter(b => b.own === p.slot).length;
  let worth = false;
  for (const k in DIRS) {
    const [dx, dy] = DIRS[k];
    for (let s = 1; s <= p.range; s++) {
      const nx = p.x + dx * s, ny = p.y + dy * s;
      const t = cellT(g, nx, ny);
      if (t === 1) break;
      if (t === 2) { if (s === 1) worth = true; break; }
      if (others.some(o => { const [ox, oy] = cellOf(o); return ox === nx && oy === ny; })) worth = true;
    }
  }
  if (worth && mine < p.maxBombs && !bombAt(g, p.x, p.y) && Math.random() < 0.85) {
    const fake = { x: p.x, y: p.y, range: p.range, pierce: p.pierce };
    const d2 = dangerSet(g, fake);
    const dt = dangerTimes(g);
    const { order } = bfs(g, p.x, p.y, (x, y) => walk(x, y) && (!dt.has(x + ',' + y) || dt.get(x + ',' + y) > 0.9));
    const escape = order.find(([x, y]) => !d2.has(x + ',' + y));
    if (escape && Math.abs(escape[0] - p.x) + Math.abs(escape[1] - p.y) <= 4 && !dt.has(escape[0] + ',' + escape[1])) { c.bomb = true; return; }
  }
  const safeWalk = (x, y) => walk(x, y) && !danger.has(x + ',' + y);
  const { order, prev } = bfs(g, p.x, p.y, safeWalk);
  let target = null;
  for (const [x, y] of order) {
    if (x === p.x && y === p.y) continue;
    if (g.items[y][x]) { target = [x, y]; break; }
  }
  if (!target && Math.random() < 0.5) {
    for (const [x, y] of order) {
      if (others.some(o => { const [ox, oy] = cellOf(o); return Math.abs(ox - x) + Math.abs(oy - y) <= 1 && (ox === x || oy === y); })) { target = [x, y]; break; }
    }
  }
  if (!target) {
    for (const [x, y] of order) {
      if (x === p.x && y === p.y) continue;
      if (Object.values(DIRS).some(([dx, dy]) => cellT(g, x + dx, y + dy) === 2)) { target = [x, y]; break; }
    }
  }
  if (!target && order.length > 1) target = order[1 + Math.floor(Math.random() * (order.length - 1))];
  if (target) c.dir = firstStep(prev, p.x, p.y, target[0], target[1]);
}
function botDir(c, p) { if (c.dir && p.curse > 0) c.dir = FLIP[c.dir]; }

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
  for (const b of g.bombs.slice()) {
    if (b.kdx || b.kdy) {
      b.kt += TICK;
      while (b.kt >= 0.09 && (b.kdx || b.kdy)) {
        b.kt -= 0.09;
        const nx = b.x + b.kdx, ny = b.y + b.kdy;
        const blocked = !open(g, nx, ny) || room.players.some(o => { if (!o.alive) return false; const [ox, oy] = cellOf(o); return ox === nx && oy === ny; });
        if (blocked) { b.kdx = 0; b.kdy = 0; } else { b.x = nx; b.y = ny; }
      }
    }
    b.timer -= TICK; if (b.timer <= 0) explode(room, b);
  }
  for (const f of g.flames) f.t -= TICK;
  g.flames = g.flames.filter(f => f.t > 0);

  for (const p of room.players) {
    const c = members(room).find(c => c.slot === p.slot);
    if (!p.alive) continue;
    if (p.dead) { p.dead -= TICK; if (p.dead <= 0) { p.alive = false; p.dead = 0; } continue; }
    if (!c) { p.dead = 0.6; continue; }
    if (p.shield > 0) p.shield -= TICK;
    if (p.ghost > 0) p.ghost -= TICK;
    if (p.curse > 0) p.curse -= TICK;
    if (c.bot) { botThink(room, c, p); botDir(c, p); }
    const dir = c.dir && p.curse > 0 ? FLIP[c.dir] : c.dir;
    if (c.bomb) {
      c.bomb = false;
      const [cx, cy] = cellOf(p);
      if (!bombAt(g, cx, cy) && g.bombs.filter(b => b.own === p.slot).length < p.maxBombs) {
        g.bombs.push({ x: cx, y: cy, timer: 2.3, range: p.range, own: p.slot, pierce: p.pierce, kdx: 0, kdy: 0, kt: 0 });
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
          if (it === 'K') p.kick = true;
          if (it === 'H') p.shield = 10;
          if (it === 'G') p.ghost = 10;
          if (it === 'P') p.pierce = true;
          if (it === 'X') p.curse = 8;
          g.items[p.y][p.x] = null;
          room.events.push(it === 'X' ? 'curse' : 'pick');
        }
      }
    }
    if (!p.moving && dir) {
      const [dx, dy] = DIRS[dir];
      p.face = dir;
      const b = bombAt(g, p.x + dx, p.y + dy);
      if (b && p.kick && !b.kdx && !b.kdy && open(g, b.x + dx, b.y + dy)) { b.kdx = dx; b.kdy = dy; b.kt = 0; }
      else if (popen(g, p, p.x + dx, p.y + dy)) { p.tx = p.x + dx; p.ty = p.y + dy; p.moving = true; p.t = 0; }
    }
    const [px, py] = cellOf(p);
    if (flameAt(g, px, py) && !(p.shield > 0)) { p.dead = 1.2; room.events.push('die'); if (process.env.DBG) console.log('death', p.slot, c.bot ? 'bot' : 'human', 'at', px, py, 'moving', p.moving, 'curse', p.curse > 0, 'bombs', JSON.stringify(g.bombs.map(b => [b.x, b.y, b.own, +b.timer.toFixed(2)]))); }
  }
  const standing = room.players.filter(p => p.alive && !p.dead);
  const total = room.players.length;
  if ((total >= 2 && standing.length <= 1) || (total < 2 && standing.length === 0)) {
    if (room.players.every(p => !p.dead)) {
      room.winner = standing.length === 1 ? standing[0].slot : -1;
      if (room.winner >= 0) {
        room.wins[room.winner] = (room.wins[room.winner] || 0) + 1;
        const wc = members(room).find(c => c.slot === room.winner);
        if (wc && wc.name && !wc.bot) addWin(wc.name).catch(() => {});
      }
      room.phase = 'end';
      room.timer = 3.5;
      room.events.push('end');
    }
  }
}

function snapshot(room) {
  const mem = members(room);
  const msg = { t: 's', room: room.code, ph: room.phase, win: room.winner, wins: room.wins, size: room.size, slots: mem.map(c => c.slot), bots: mem.filter(c => c.bot).map(c => c.slot), names: Object.fromEntries(mem.map(c => [c.slot, c.name || ''])), ev: room.events };
  if (room.g) {
    const g = room.g;
    msg.w = g.W; msg.h = g.H;
    msg.grid = g.grid.map(r => r.join('')).join('');
    const it = [];
    for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) if (g.items[y][x]) it.push([x, y, g.items[y][x]]);
    msg.items = it;
    msg.bombs = g.bombs.map(b => [b.x, b.y, +b.timer.toFixed(2)]);
    msg.flames = g.flames.map(f => [f.x, f.y, +f.t.toFixed(2)]);
    msg.pl = room.players.map(p => [p.slot, p.x, p.y, p.tx, p.ty, +p.t.toFixed(3), p.moving ? 1 : 0, p.face, p.speed, p.alive ? 1 : 0, +p.dead.toFixed(2), p.shield > 0 ? +p.shield.toFixed(1) : 0, p.ghost > 0 ? 1 : 0, p.curse > 0 ? 1 : 0]);
  }
  room.events = [];
  return JSON.stringify(msg);
}

function send(ws, o) { if (ws && ws.readyState === 1) ws.send(typeof o === 'string' ? o : JSON.stringify(o)); }
function freeSlot(room) { const used = new Set(members(room).map(c => c.slot)); let s = 0; while (used.has(s)) s++; return s; }
function humans(room) { return members(room).filter(c => !c.bot).length; }

wss.on('connection', ws => {
  let room = null, me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'join') {
      let r;
      if (m.room) {
        r = rooms.get(String(m.room).toUpperCase().trim());
        if (!r) return send(ws, { t: 'err', m: 'No room with that code' });
        if (r.clients.size >= MAXP) {
          const bot = members(r).filter(c => c.bot).pop();
          if (!bot || r.phase === 'play') return send(ws, { t: 'err', m: 'Room is full' });
          r.clients.delete(bot.key);
        }
      } else {
        r = { code: code(), clients: new Map(), phase: 'lobby', events: [], wins: [0, 0, 0, 0], winner: -1, g: null, players: [], size: SIZES[m.size] ? m.size : 'normal' };
        rooms.set(r.code, r);
      }
      const slot = freeSlot(r);
      me = { ws, key: ws, slot, dir: null, bomb: false, name: cleanName(m.name) };
      r.clients.set(ws, me);
      room = r;
      send(ws, { t: 'joined', room: r.code, slot });
      return;
    }
    if (!room || !me) return;
    if (m.t === 'in') me.dir = DIRS[m.d] ? m.d : null;
    if (m.t === 'b') me.bomb = true;
    if (m.t === 'start' && room.phase === 'lobby' && room.clients.size >= 2) newRound(room);
    if (m.t === 'bot' && room.phase !== 'play') {
      if (m.add && room.clients.size < MAXP) {
        const key = {};
        room.clients.set(key, { key, bot: true, slot: freeSlot(room), dir: null, bomb: false, name: 'BOT' });
      } else if (!m.add) {
        const bot = members(room).filter(c => c.bot).pop();
        if (bot) room.clients.delete(bot.key);
      }
    }
    if (m.t === 'size' && room.phase === 'lobby' && SIZES[m.size]) room.size = m.size;
  });
  ws.on('close', () => {
    if (!room) return;
    room.clients.delete(ws);
    if (humans(room) === 0) rooms.delete(room.code);
  });
});

setInterval(() => {
  for (const room of rooms.values()) {
    try { step(room); } catch (e) { console.log('step error', e.message); }
    const s = snapshot(room);
    for (const c of members(room)) if (!c.bot) send(c.ws, s);
  }
}, TICK * 1000);

setInterval(() => {
  for (const c of wss.clients) { if (c.readyState === 1) c.ping(); }
}, 20000);

srv.listen(PORT, () => console.log('fartman server on ' + PORT));
