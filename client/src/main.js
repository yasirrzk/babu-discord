import './style.css';
import { DiscordSDK } from '@discord/embedded-app-sdk';

const els = {
  trackTitle: document.getElementById('track-title'),
  trackMeta: document.getElementById('track-meta'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  lyricsStage: document.getElementById('lyrics-stage'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyDesc: document.getElementById('empty-desc'),
  lyricsList: document.getElementById('lyrics-list'),
  playerBar: document.getElementById('player-bar'),
  timeCurrent: document.getElementById('time-current'),
  timeTotal: document.getElementById('time-total'),
  progressFill: document.getElementById('progress-fill'),
  pauseBadge: document.getElementById('pause-badge'),
};

const state = {
  track: null,
  pos: 0,
  paused: true,
  syncAt: performance.now(),
  activeIdx: -1,
  lineEls: [],
};

function setStatus(kind, label) {
  els.statusDot.className = `status-dot ${kind}`;
  els.statusText.textContent = label;
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function livePosition() {
  if (!state.track) return 0;
  const elapsed = state.paused ? 0 : (performance.now() - state.syncAt) / 1000;
  const raw = state.pos + elapsed;
  return state.track.duration ? Math.min(raw, state.track.duration) : raw;
}

function showIdle() {
  state.track = null;
  state.activeIdx = -1;
  state.lineEls = [];

  els.trackTitle.textContent = 'Menunggu lagu...';
  els.trackMeta.textContent = 'Ketik /play di voice channel';
  els.lyricsList.innerHTML = '';
  els.lyricsList.classList.add('hidden');
  els.playerBar.classList.add('hidden');
  els.emptyState.classList.remove('hidden');
  els.emptyTitle.textContent = 'Belum ada lagu yang diputar';
  els.emptyDesc.innerHTML =
    'Gunakan perintah <code>/play &lt;judul lagu&gt;</code> di Discord untuk mulai memutar musik dan menampilkan lirik.';
}

function renderTrack(track) {
  state.track = track;
  state.pos = 0;
  state.paused = false;
  state.syncAt = performance.now();
  state.activeIdx = -1;

  els.trackTitle.textContent = track.title || 'Tanpa Judul';
  const metaParts = [track.artist, track.requestedBy ? `Diminta oleh ${track.requestedBy}` : ''].filter(Boolean);
  els.trackMeta.textContent = metaParts.join(' • ') || 'Sedang diputar';

  els.timeTotal.textContent = formatTime(track.duration);
  els.playerBar.classList.remove('hidden');
  els.pauseBadge.classList.add('hidden');

  els.lyricsList.innerHTML = '';
  state.lineEls = [];

  if (!track.hasLyrics || !Array.isArray(track.lines) || track.lines.length === 0) {
    els.lyricsList.classList.add('hidden');
    els.emptyState.classList.remove('hidden');
    els.emptyTitle.textContent = track.title || 'Sedang diputar';
    els.emptyDesc.textContent = 'Lirik bertimestamp tidak tersedia untuk lagu ini.';
    return;
  }

  els.emptyState.classList.add('hidden');
  els.lyricsList.classList.remove('hidden');

  const frag = document.createDocumentFragment();
  for (const line of track.lines) {
    const div = document.createElement('div');
    const text = (line.text || '').trim();
    div.className = text ? 'lyric-line' : 'lyric-line instrumental';
    div.textContent = text || '• • •';
    frag.appendChild(div);
    state.lineEls.push(div);
  }
  els.lyricsList.appendChild(frag);
  els.lyricsStage.scrollTop = 0;
}

function findActiveLine(lines, t) {
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].t <= t) idx = i;
    else break;
  }
  return idx;
}

function updatePlaybackUI() {
  if (state.track) {
    const pos = livePosition();
    els.timeCurrent.textContent = formatTime(pos);
    const pct = state.track.duration > 0 ? Math.min(100, (pos / state.track.duration) * 100) : 0;
    els.progressFill.style.width = `${pct.toFixed(2)}%`;
    els.pauseBadge.classList.toggle('hidden', !state.paused);

    if (state.lineEls.length > 0) {
      const offset = Number(state.track.lyricOffset) || 0;
      const idx = findActiveLine(state.track.lines, pos + offset);
      if (idx !== state.activeIdx) {
        state.activeIdx = idx;
        for (let i = 0; i < state.lineEls.length; i++) {
          const el = state.lineEls[i];
          el.classList.toggle('active', i === idx);
          el.classList.toggle('past', i < idx);
        }
        if (idx >= 0 && state.lineEls[idx]) {
          state.lineEls[idx].scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    }
  }
  requestAnimationFrame(updatePlaybackUI);
}

async function resolveGuildId() {
  const params = new URLSearchParams(window.location.search);
  const inDiscord = params.has('frame_id');

  if (inDiscord) {
    const hostMatch = window.location.hostname.match(/^(\d+)\.discordsays\.com$/);
    const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID || hostMatch?.[1];
    if (clientId) {
      try {
        const sdk = new DiscordSDK(clientId);
        await sdk.ready();
        if (sdk.guildId) return sdk.guildId;
      } catch (err) {
        console.warn('DiscordSDK ready gagal:', err);
      }
    }
  }

  return params.get('guild_id') || params.get('guild') || '';
}

function connectWS(guildId) {
  let retryDelay = 1000;

  function open() {
    setStatus('connecting', 'Menghubungkan...');
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws?guild=${encodeURIComponent(guildId)}`;
    const ws = new WebSocket(wsUrl);

    ws.addEventListener('open', () => {
      retryDelay = 1000;
      setStatus('connected', 'Terhubung');
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'track' && msg.track) {
        renderTrack(msg.track);
      } else if (msg.type === 'sync') {
        state.pos = Number(msg.pos) || 0;
        state.paused = Boolean(msg.paused);
        state.syncAt = performance.now();
      } else if (msg.type === 'idle') {
        showIdle();
      }
    });

    ws.addEventListener('close', () => {
      setStatus('connecting', 'Menyambung ulang...');
      setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 1.5, 10_000);
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  open();
}

async function bootstrap() {
  requestAnimationFrame(updatePlaybackUI);

  const guildId = await resolveGuildId();
  if (!/^\d{5,25}$/.test(guildId)) {
    setStatus('error', 'Guild tidak ditemukan');
    els.emptyTitle.textContent = 'Guild ID tidak terdeteksi';
    els.emptyDesc.innerHTML =
      'Buka Activity ini dari Voice Channel Discord, atau uji lewat browser dengan menambahkan <code>?guild=&lt;GUILD_ID&gt;</code> di URL.';
    return;
  }

  connectWS(guildId);
}

bootstrap();
