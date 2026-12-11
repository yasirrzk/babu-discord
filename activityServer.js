// Server kecil untuk Discord Activity:
//  - menyajikan halaman lirik hasil build (client/dist)
//  - WebSocket /ws?guild=<id> yang mendorong lagu + posisi putar ke Activity
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const GUILD_RE = /^\d{5,25}$/;
const MAX_CLIENTS_PER_ROOM = 200;

function startActivityServer({
  port = 3000,
  host = '127.0.0.1',
  distDir = path.join(__dirname, 'client', 'dist'),
  onControl = null,
} = {}) {
  let controlHandler = onControl;
  function setControlHandler(fn) {
    controlHandler = fn;
  }
  const root = path.resolve(distDir);
  // guildId -> { clients:Set<ws>, track, pos, paused, syncAt }
  const rooms = new Map();

  function getRoom(guildId) {
    let room = rooms.get(guildId);
    if (!room) {
      room = { clients: new Set(), track: null, pos: 0, paused: true, syncAt: Date.now() };
      rooms.set(guildId, room);
    }
    return room;
  }

  function dropIfEmpty(guildId) {
    const room = rooms.get(guildId);
    if (room && !room.track && room.clients.size === 0) rooms.delete(guildId);
  }

  function sendTo(ws, msg) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  function broadcast(room, msg) {
    if (room.clients.size === 0) return;
    const data = JSON.stringify(msg);
    for (const ws of room.clients) {
      if (ws.readyState === ws.OPEN) ws.send(data);
    }
  }

  function livePos(room) {
    return room.paused ? room.pos : room.pos + (Date.now() - room.syncAt) / 1000;
  }

  // ───────── API untuk bot ─────────
  function setTrack(guildId, track) {
    const room = getRoom(guildId);
    room.track = track;
    room.pos = 0;
    room.paused = true;
    room.syncAt = Date.now();
    broadcast(room, { type: 'track', track });
    broadcast(room, { type: 'sync', pos: 0, paused: true });
  }

  function sync(guildId, pos, paused) {
    const room = rooms.get(guildId);
    if (!room || !room.track) return;
    room.pos = pos;
    room.paused = !!paused;
    room.syncAt = Date.now();
    broadcast(room, { type: 'sync', pos, paused: !!paused });
  }

  function clear(guildId) {
    const room = rooms.get(guildId);
    if (!room) return;
    room.track = null;
    room.pos = 0;
    room.paused = true;
    broadcast(room, { type: 'idle' });
    dropIfEmpty(guildId);
  }

  // ───────── HTTP (file statis) ─────────
  function serveFile(res, filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const stream = fs.createReadStream(filePath);
    stream.on('open', () => {
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      stream.pipe(res);
    });
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Tidak ditemukan');
    });
  }

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400);
      return res.end('Bad request');
    }

    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('ok');
    }

    if (pathname === '/cover') {
      const parsed = new URL(req.url, 'http://localhost');
      const guildId = parsed.searchParams.get('guild') || '';
      const room = GUILD_RE.test(guildId) ? rooms.get(guildId) : null;
      const thumbUrl = room?.track?.thumbnail;
      if (!thumbUrl || !/^https?:\/\//i.test(thumbUrl)) {
        res.writeHead(404);
        return res.end();
      }
      fetch(thumbUrl)
        .then(async (upstream) => {
          if (!upstream.ok) {
            res.writeHead(404);
            return res.end();
          }
          const ct = upstream.headers.get('content-type') || 'image/jpeg';
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(200, {
            'Content-Type': ct,
            'Cache-Control': 'private, max-age=60',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(buf);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
      return;
    }

    const indexFile = path.join(root, 'index.html');
    if (!fs.existsSync(indexFile)) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Tampilan Activity belum dibuild. Jalankan: npm run build');
    }

    const target = path.join(root, path.normalize(pathname));
    if (target !== root && !target.startsWith(root + path.sep)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    fs.stat(target, (err, stat) => {
      if (!err && stat.isFile()) return serveFile(res, target);
      // Path tanpa ekstensi (misal "/") jatuh ke index.html; file yang hilang tetap 404
      if (path.extname(pathname) === '') return serveFile(res, indexFile);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Tidak ditemukan');
    });
  });

  // ───────── WebSocket ─────────
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return socket.destroy();
    }
    const guildId = url.searchParams.get('guild') || '';
    if (url.pathname !== '/ws' || !GUILD_RE.test(guildId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    const room = getRoom(guildId);
    if (room.clients.size >= MAX_CLIENTS_PER_ROOM) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      dropIfEmpty(guildId);
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.guildId = guildId;
      wss.emit('connection', ws);
    });
  });

  wss.on('connection', (ws) => {
    const room = getRoom(ws.guildId);
    room.clients.add(ws);
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.type === 'control' && ['prev', 'next', 'togglePause'].includes(msg.action)) {
        controlHandler?.(ws.guildId, msg.action);
      }
    });
    ws.on('close', () => {
      room.clients.delete(ws);
      dropIfEmpty(ws.guildId);
    });

    if (room.track) {
      sendTo(ws, { type: 'track', track: room.track });
      sendTo(ws, { type: 'sync', pos: livePos(room), paused: room.paused });
    } else {
      sendTo(ws, { type: 'idle' });
    }
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25_000);
  heartbeat.unref();

  server.on('error', (err) => {
    console.error(`Server Activity gagal jalan di port ${port}: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`Server Activity jalan di http://${host}:${port}`);
  });

  function close() {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
  }

  return { server, setTrack, sync, clear, setControlHandler, close };
}

module.exports = { startActivityServer };