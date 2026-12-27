import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const PORT = process.env.PORT || 3001;
const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
};

// Static file server for the client
const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path === '/') path = '/index.html';
    const filePath = normalize(join(PUBLIC_DIR, path));
    if (!filePath.startsWith(PUBLIC_DIR)) throw new Error('forbidden');
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

const wss = new WebSocketServer({ server });
const players = new Map(); // id -> { ws, x, z, rot, speed, color, name }

// ---------- race database: persistent lap-time leaderboard ----------
const db = new DatabaseSync('game.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS race_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id TEXT NOT NULL,
    name TEXT NOT NULL,
    lap_ms INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )
`);

function topResults(n = 10) {
  return db.prepare('SELECT name, lap_ms FROM race_results ORDER BY lap_ms ASC LIMIT ?').all(n)
    .map(r => ({ name: r.name, ms: r.lap_ms }));
}

function recordLap(playerId, name, ms) {
  db.prepare('INSERT INTO race_results (player_id, name, lap_ms, created_at) VALUES (?, ?, ?, ?)')
    .run(playerId, name, Math.round(ms), Date.now());
  return topResults(10);
}

function broadcast(msg, exceptId = null, room = 'public') {
  const data = JSON.stringify(msg);
  for (const [id, p] of players) {
    if (id !== exceptId && p.room === room && p.ws.readyState === 1) p.ws.send(data);
  }
}

function sendWelcome(ws, id, room) {
  ws.send(JSON.stringify({ type: 'welcome', id, room, players: playerList(id, room), leaderboard: topResults(10) }));
}

wss.on('connection', (ws) => {
  const id = crypto.randomUUID();
  const player = { ws, room: 'public', x: 0, z: 0, rot: 0, speed: 0, name: 'Racer', color: '#%06x'.replace('%06x', Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0')) };
  players.set(id, player);

  sendWelcome(ws, id, 'public');
  broadcast({ type: 'join', id, ...publicState(player) }, id, 'public');
  console.log(`[+] player ${id} joined public (${players.size} online)`);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'room') {
      // move this connection into a lobby room — re-sync roster for that room
      const oldRoom = player.room;
      player.room = String(msg.room || 'public').slice(0, 40);
      sendWelcome(ws, id, player.room);
      if (oldRoom !== player.room) {
        broadcast({ type: 'leave', id }, null, oldRoom);
        broadcast({ type: 'join', id, ...publicState(player) }, id, player.room);
      }
    } else if (msg.type === 'state') {
      // basic validation + clamp to keep a sane world
      player.x = clamp(msg.x, -460, 460);
      player.z = clamp(msg.z, -460, 460);
      player.rot = Number(msg.rot) || 0;
      player.speed = clamp(msg.speed, -60, 60);
      broadcast({ type: 'state', id, ...publicState(player) }, null, player.room);
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
    } else if (msg.type === 'hello') {
      // client introduces itself (race name)
      player.name = String(msg.name || 'Racer').slice(0, 24);
    } else if (msg.type === 'race') {
      // checkpoint progress → relay so others can see who's racing where
      broadcast({
        type: 'raceState', id, name: player.name,
        cp: clamp(msg.cp, 0, 50) | 0, lap: clamp(msg.lap, 0, 99) | 0,
        d: clamp(Number(msg.d) || 0, 0, 999), // dist to next gate → finer standings
      }, null, player.room);
    } else if (msg.type === 'lap') {
      // finished a lap → validate, persist to DB, broadcast fresh leaderboard
      const ms = Number(msg.ms);
      if (Number.isFinite(ms) && ms > 1000 && ms < 3600000) {
        const name = String(msg.name || player.name || 'Racer').slice(0, 24);
        player.name = name;
        const top = recordLap(id, name, ms);
        broadcast({ type: 'leaderboard', top, justFinished: { id, name, ms: Math.round(ms) } }, null, player.room);
        console.log(`[lap] ${name}: ${(ms / 1000).toFixed(2)}s`);
      }
    }
  });

  ws.on('close', () => {
    const room = player.room;
    players.delete(id);
    broadcast({ type: 'leave', id }, null, room);
    console.log(`[-] player ${id} left ${room} (${players.size} online)`);
  });
});

function publicState(p) {
  return { x: p.x, z: p.z, rot: p.rot, speed: p.speed, color: p.color };
}

function playerList(exceptId, room = 'public') {
  const list = {};
  for (const [id, p] of players) {
    if (id !== exceptId && p.room === room) list[id] = { ...publicState(p) };
  }
  return list;
}

function clamp(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, n));
}

server.listen(PORT, () => {
  console.log(`Car game server running at http://localhost:${PORT}`);
});
