import './style.css';
import { DiscordSDK } from '@discord/embedded-app-sdk';

const els = {
  bgArt: document.getElementById('bg-art'),
  coverWrap: document.getElementById('cover-wrap'),
  coverArt: document.getElementById('cover-art'),
  trackTitle: document.getElementById('track-title'),
  trackMeta: document.getElementById('track-meta'),
  statusWrap: document.getElementById('status-wrap'),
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
  btnPrev: document.getElementById('btn-prev'),
  btnPlayPause: document.getElementById('btn-playpause'),
  btnNext: document.getElementById('btn-next'),
  iconPause: document.getElementById('icon-pause'),
  iconPlay: document.getElementById('icon-play'),
  syncWrap: document.querySelector('.sync-nudge'),
  syncMinus: document.getElementById('sync-minus'),
  syncPlus: document.getElementById('sync-plus'),
  syncVal: document.getElementById('sync-val'),
};

const state = {
  guildId: '',
  ws: null,
  track: null,
  pos: 0,
  paused: true,
  syncAt: performance.now(),
  activeIdx: -1,
  lastTimeText: '',
  userOffset: 0,
  tickId: null,
  coverReqId: 0,
  lineEls: [],
};

function sendControl(action) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'control', action }));
  }
}

function updateSyncBadge() {
  const v = state.userOffset;
  els.syncVal.textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)}s`;
  els.syncWrap.classList.toggle('adjusted', v !== 0);
}

function stopTicker() {
  if (state.tickId !== null) {
    clearInterval(state.tickId);
    state.tickId = null;
  }
}

function ensureTicker() {
  if (!state.track || state.paused) {
    stopTicker();
    return;
  }
  if (state.tickId === null) {
    state.tickId = setInterval(updatePlaybackUI, 120);
  }
}

function setStatus(kind, label) {
  els.statusDot.className = `status-dot ${kind}`;
  els.statusText.textContent = label;
  els.statusWrap.classList.toggle('is-connected', kind === 'connected');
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

function clearCover() {
  state.coverReqId++;
  els.bgArt.classList.remove('visible');
  els.bgArt.classList.add('hidden');
  els.bgArt.src = '';
  els.bgArt.removeAttribute('src');
  els.coverWrap.classList.add('hidden');
  els.coverArt.src = '';
  els.coverArt.removeAttribute('src');
}

function loadCover(track) {
  clearCover();
  if (!track.thumbnail || !state.guildId) return;
  const reqId = ++state.coverReqId;
  const coverUrl = `./cover?guild=${encodeURIComponent(state.guildId)}&v=${encodeURIComponent(track.id ?? '')}`;
  const probe = new Image();
  probe.onload = () => {
    if (reqId !== state.coverReqId || state.track?.id !== track.id) return;
    els.coverArt.src = coverUrl;
    els.coverWrap.classList.remove('hidden');
    els.bgArt.src = coverUrl;
    els.bgArt.classList.remove('hidden');
    requestAnimationFrame(() => {
      if (reqId === state.coverReqId) els.bgArt.classList.add('visible');
    });
  };
  probe.onerror = () => {
    if (reqId === state.coverReqId) clearCover();
  };
  probe.src = coverUrl;
}

function showIdle() {
  stopTicker();
  state.track = null;
  state.activeIdx = -1;
  state.lastTimeText = '';
  state.userOffset = 0;
  state.lineEls = [];

  clearCover();
  els.trackTitle.textContent = '';
  els.trackMeta.textContent = '';
  els.lyricsList.innerHTML = '';
  els.lyricsList.classList.add('hidden');
  els.playerBar.classList.add('hidden');
  els.emptyState.classList.remove('hidden');
  els.emptyTitle.textContent = 'Sunyi sejenak';
  els.emptyDesc.innerHTML = 'Putar lagu lewat <code>/play</code> di voice channel untuk menampilkan lirik.';
}

function renderTrack(track) {
  stopTicker();
  state.track = track;
  state.pos = 0;
  state.paused = true;
  state.syncAt = performance.now();
  state.activeIdx = -1;
  state.lastTimeText = '';
  state.userOffset = 0;
  updateSyncBadge();

  loadCover(track);

  els.trackTitle.textContent = track.title || 'Tanpa Judul';
  const metaParts = [track.artist, track.requestedBy ? `diminta ${track.requestedBy}` : ''].filter(Boolean);
  els.trackMeta.textContent = metaParts.join(' · ');

  els.timeCurrent.textContent = '0:00';
  els.timeTotal.textContent = formatTime(track.duration);
  els.progressFill.style.transform = 'scaleX(0)';
  els.playerBar.classList.remove('hidden');
  els.btnPrev.disabled = !track.canPrev;
  els.iconPause.classList.remove('hidden');
  els.iconPlay.classList.add('hidden');

  els.lyricsList.innerHTML = '';
  els.lyricsList.classList.remove('static');
  state.lineEls = [];

  const hasSynced = Boolean(track.hasLyrics && Array.isArray(track.lines) && track.lines.length > 0);
  const hasPlain = Boolean(Array.isArray(track.plainLines) && track.plainLines.length > 0);
  els.syncWrap.classList.toggle('hidden', !hasSynced);

  if (!hasSynced && !hasPlain) {
    els.lyricsList.classList.add('hidden');
    els.emptyState.classList.remove('hidden');
    els.emptyTitle.textContent = track.title || 'Sedang diputar';
    els.emptyDesc.textContent = 'Lirik belum tersedia untuk lagu ini.';
    return;
  }

  els.emptyState.classList.add('hidden');
  els.lyricsList.classList.remove('hidden');

  const frag = document.createDocumentFragment();
  if (hasSynced) {
    for (const line of track.lines) {
      const div = document.createElement('div');
      const text = (line.text || '').trim();
      if (text) {
        div.className = 'lyric-line';
        div.textContent = text;
      } else {
        div.className = 'lyric-line instrumental';
        div.innerHTML = '<span></span><span></span><span></span>';
      }
      frag.appendChild(div);
      state.lineEls.push(div);
    }
  } else {
    els.lyricsList.classList.add('static');
    for (const line of track.plainLines) {
      const div = document.createElement('div');
      if (line) {
        div.className = 'lyric-line';
        div.textContent = line;
      } else {
        div.className = 'lyric-spacer';
      }
      frag.appendChild(div);
    }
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
  if (!state.track) return;

  const pos = livePosition();
  const timeText = formatTime(pos);
  if (timeText !== state.lastTimeText) {
    state.lastTimeText = timeText;
    els.timeCurrent.textContent = timeText;
  }

  const ratio = state.track.duration > 0 ? Math.min(1, pos / state.track.duration) : 0;
  els.progressFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
  const showPlay = state.paused && pos > 0;
  els.iconPause.classList.toggle('hidden', showPlay);
  els.iconPlay.classList.toggle('hidden', !showPlay);

  if (state.lineEls.length > 0) {
    const offset = (Number(state.track.lyricOffset) || 0) + state.userOffset;
    const idx = findActiveLine(state.track.lines, pos + offset);
    if (idx !== state.activeIdx) {
      const prev = state.activeIdx;
      state.activeIdx = idx;

      const lo = prev >= 0 ? Math.max(0, Math.min(prev, idx) - 1) : 0;
      const hi = prev >= 0 ? Math.min(state.lineEls.length - 1, Math.max(prev, idx) + 1) : state.lineEls.length - 1;
      for (let i = lo; i <= hi; i++) {
        const el = state.lineEls[i];
        el.classList.toggle('active', i === idx);
        el.classList.toggle('past', i < idx);
        el.classList.toggle('near', Math.abs(i - idx) === 1);
      }

      const activeEl = state.lineEls[idx];
      if (idx >= 0 && activeEl) {
        const targetTop = activeEl.offsetTop - els.lyricsStage.clientHeight / 2 + activeEl.offsetHeight / 2;
        els.lyricsStage.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
      }
    }
  }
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
    setStatus('connecting', 'menghubungkan');
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws?guild=${encodeURIComponent(guildId)}`;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.addEventListener('open', () => {
      retryDelay = 1000;
      setStatus('connected', 'terhubung');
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
        updatePlaybackUI();
        ensureTicker();
      } else if (msg.type === 'idle') {
        showIdle();
      }
    });

    ws.addEventListener('close', () => {
      setStatus('connecting', 'menyambung ulang');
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
  els.btnPrev.addEventListener('click', () => sendControl('prev'));
  els.btnPlayPause.addEventListener('click', () => sendControl('togglePause'));
  els.btnNext.addEventListener('click', () => sendControl('next'));

  els.syncMinus.addEventListener('click', () => {
    state.userOffset = Math.round((state.userOffset - 0.5) * 10) / 10;
    updateSyncBadge();
    updatePlaybackUI();
  });
  els.syncPlus.addEventListener('click', () => {
    state.userOffset = Math.round((state.userOffset + 0.5) * 10) / 10;
    updateSyncBadge();
    updatePlaybackUI();
  });

  const guildId = await resolveGuildId();
  if (!/^\d{5,25}$/.test(guildId)) {
    setStatus('error', 'guild tidak ditemukan');
    els.emptyTitle.textContent = 'Buka dari Voice Channel';
    els.emptyDesc.innerHTML =
      'Jalankan Activity ini dari Discord, atau uji lokal dengan menambahkan <code>?guild=&lt;GUILD_ID&gt;</code>.';
    return;
  }

  state.guildId = guildId;
  connectWS(guildId);
}

bootstrap();
