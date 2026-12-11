require('dotenv').config();
const { Readable } = require('stream');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const {
  Client,
  Events,
  GatewayIntentBits,
  ChannelType,
  ActivityType,
  ApplicationCommandType,
  EntryPointCommandHandlerType,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const {
  joinVoiceChannel,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType,
} = require('@discordjs/voice');
const googleTTS = require('google-tts-api');
const { startActivityServer } = require('./activityServer');
const { AudioMixer } = require('./audioMixer');

const execFileP = promisify(execFile);

const TOKEN = process.env.DISCORD_TOKEN;
let targetChannelId = '1372568709021044761';
let shouldStay = true;

// Geser lirik kalau terasa terlalu cepat (angka negatif) atau terlambat (positif), satuan detik
const LYRIC_OFFSET = 0;
// Kompensasi latensi buffer PCM -> Opus -> Discord VC (detik)
const PIPELINE_LATENCY_SEC = 0.25;

// ───────────────────────── Activity (tampilan lirik) ─────────────────────────
// Port ini yang dipetakan lewat tunnel / URL Mappings di Developer Portal.
// ACTIVITY_HOST=0.0.0.0 hanya perlu kalau bot jalan di Docker atau hosting yang
// meneruskan trafik dari luar container.
const activity = startActivityServer({
  port: Number(process.env.PORT) || 3000,
  host: process.env.ACTIVITY_HOST || '127.0.0.1',
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const commands = [
  // Entry point: dipakai Discord untuk membuka Activity dari App Launcher.
  // Wajib ikut didaftarkan karena set() di bawah menimpa semua command global.
  {
    name: 'launch',
    description: 'Buka Activity lirik',
    type: ApplicationCommandType.PrimaryEntryPoint,
    handler: EntryPointCommandHandlerType.DiscordLaunchActivity,
  },
  new SlashCommandBuilder()
    .setName('activity')
    .setDescription('Buka Activity lirik langsung dari chat'),
  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Pindahkan bot untuk stay di Voice Channel kamu saat ini'),
  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Keluarkan bot dari Voice Channel'),
  new SlashCommandBuilder()
    .setName('lirik')
    .setDescription('Cari dan tampilkan lirik lagu')
    .addStringOption((opt) =>
      opt
        .setName('lagu')
        .setDescription('Judul lagu (bisa tambah nama artis, misal: Nina Feast)')
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Putar lagu, playlist, atau mix YouTube dengan lirik berjalan')
    .addStringOption((opt) =>
      opt
        .setName('query')
        .setDescription('Judul lagu + artis, atau link YouTube (video / playlist / mix)')
        .setRequired(true)
    ),
  new SlashCommandBuilder().setName('skip').setDescription('Lewati lagu yang sedang diputar'),
  new SlashCommandBuilder().setName('stop').setDescription('Hentikan lagu dan kosongkan antrean'),
  new SlashCommandBuilder().setName('pause').setDescription('Jeda lagu'),
  new SlashCommandBuilder().setName('resume').setDescription('Lanjutkan lagu'),
  new SlashCommandBuilder().setName('queue').setDescription('Lihat daftar antrean musik saat ini'),
];

// ───────────────────────── Audio Player & Mixer ─────────────────────────
const audioPlayer = createAudioPlayer();
const audioMixer = new AudioMixer();

function attachMixerToConnection(connection, { stream, isNew }) {
  connection.subscribe(audioPlayer);
  if (isNew || audioPlayer.state.status === AudioPlayerStatus.Idle) {
    const resource = createAudioResource(stream, { inputType: StreamType.Raw });
    audioPlayer.play(resource);
  }
}

// ───────────────────────── Musik & Lirik ─────────────────────────
const musicQueue = [];
const musicHistory = [];
let current = null; // { ...track, proc, resource, timer }
let panelMessage = null;
let currentVolume = 1.0;
let loopTrack = false;
let skipHistoryPush = false;
let trackSeq = 0;

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  if (!s) return 'Live';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  return `${m}m ${rem}s`;
}

function buildMusicPanel(track, { paused = false, ended = false } = {}) {
  const embed = new EmbedBuilder()
    .setColor(ended ? 0x2b2d31 : 0x5865f2)
    .setAuthor({
      name: ended ? 'MUSIC PANEL (SELESAI)' : 'MUSIC PANEL',
      iconURL: client.user?.displayAvatarURL(),
    })
    .setDescription(`💿 [\`${track.title}\`](${track.url})`)
    .addFields(
      {
        name: '👤 Requested By',
        value: track.requestedById ? `<@${track.requestedById}>` : `\`${track.requestedBy}\``,
        inline: true,
      },
      {
        name: '⏱️ Music Duration',
        value: `\`${formatDuration(track.duration)}\``,
        inline: true,
      },
      {
        name: '🎤 Music Author',
        value: `\`${track.artist || 'Unknown'}\``,
        inline: true,
      }
    )
    .setFooter({
      text: `Volume: ${Math.round(currentVolume * 100)}% • Loop: ${loopTrack ? 'ON' : 'OFF'} • Antrean: ${musicQueue.length}`,
    });

  if (track.thumbnail) embed.setThumbnail(track.thumbnail);

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_vol_down')
      .setLabel('Down')
      .setEmoji('🔉')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(ended),
    new ButtonBuilder()
      .setCustomId('music_back')
      .setLabel('Back')
      .setEmoji('⏮️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(ended || musicHistory.length === 0),
    new ButtonBuilder()
      .setCustomId('music_pause')
      .setLabel(paused ? 'Resume' : 'Pause')
      .setEmoji(paused ? '▶️' : '⏸️')
      .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(ended),
    new ButtonBuilder()
      .setCustomId('music_skip')
      .setLabel('Skip')
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(ended),
    new ButtonBuilder()
      .setCustomId('music_vol_up')
      .setLabel('Up')
      .setEmoji('🔊')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(ended)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_shuffle')
      .setLabel('Shuffle')
      .setEmoji('🔀')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(ended || musicQueue.length < 2),
    new ButtonBuilder()
      .setCustomId('music_loop')
      .setLabel('Loop')
      .setEmoji('🔁')
      .setStyle(loopTrack ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(ended),
    new ButtonBuilder()
      .setCustomId('music_stop')
      .setLabel('Stop')
      .setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(ended),
    new ButtonBuilder()
      .setCustomId('music_queue')
      .setLabel('Queue')
      .setEmoji('📜')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(ended),
    new ButtonBuilder()
      .setCustomId('music_activity')
      .setLabel('Activity')
      .setEmoji('🚀')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(ended)
  );

  return { content: '', embeds: [embed], components: [row1, row2] };
}

async function disableOldPanel(track) {
  if (!panelMessage || !track) return;
  const old = panelMessage;
  panelMessage = null;
  await old.edit(buildMusicPanel(track, { ended: true })).catch(() => {});
}

function buildQueueEmbed() {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('📜 Antrean Musik');

  const nowPlaying = current
    ? `▶️ [${current.title}](${current.url}) (\`${formatDuration(current.duration)}\`) — ${
        current.requestedById ? `<@${current.requestedById}>` : current.requestedBy
      }`
    : '_Tidak ada lagu yang sedang diputar_';

  embed.addFields({ name: 'Sedang Diputar', value: nowPlaying });

  if (musicQueue.length === 0) {
    embed.addFields({ name: 'Berikutnya (0)', value: '_Antrean kosong_' });
  } else {
    const list = musicQueue
      .slice(0, 15)
      .map(
        (t, idx) =>
          `**${idx + 1}.** [${t.title}](${t.url}) (\`${formatDuration(t.duration)}\`) — ${
            t.requestedById ? `<@${t.requestedById}>` : t.requestedBy
          }`
      )
      .join('\n');
    const more = musicQueue.length > 15 ? `\n...dan **${musicQueue.length - 15}** lagu lainnya` : '';
    embed.addFields({
      name: `Berikutnya (${musicQueue.length})`,
      value: (list + more).slice(0, 1024),
    });
  }

  const totalDur = (current?.duration || 0) + musicQueue.reduce((sum, t) => sum + (t.duration || 0), 0);
  embed.setFooter({
    text: `Loop: ${loopTrack ? 'ON' : 'OFF'} • Total durasi: ${formatDuration(totalDur)}`,
  });

  return embed;
}

function parseLRC(lrc, scale = 1) {
  return lrc
    .split('\n')
    .map((l) => {
      const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
      return m ? { t: (+m[1] * 60 + parseFloat(m[2])) * scale, text: m[3] } : null;
    })
    .filter(Boolean);
}

function cleanTitle(title) {
  return title
    .replace(/[\(\[][^\)\]]*[\)\]]/g, '')
    .replace(/official|video|music|lyrics?|lirik|audio|mv|hd|4k/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripCoverTitle(title) {
  return cleanTitle(title)
    .replace(/[-–—|]\s*(?:cover|acoustic|live|remix|karaoke|slowed|reverb|sped\s*up|fingerstyle|piano|guitar|version|ver\.?).*$/i, '')
    .replace(/\b(?:cover\s+by|covered\s+by|feat\.?|ft\.?)\s+.*$/i, '')
    .replace(/\b(?:cover|acoustic|live|remix|karaoke|slowed|reverb|sped\s*up)\b/gi, '')
    .replace(/[-–—|]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const MAX_PLAYLIST_ITEMS = 50;
const MAX_MIX_ITEMS = 25;

function parsePlaylistInfo(query) {
  if (!/^https?:\/\//i.test(query)) return { isList: false, isMix: false };
  try {
    const u = new URL(query);
    const list = u.searchParams.get('list');
    if (list) return { isList: true, isMix: /^RD/i.test(list) };
    if (u.pathname.startsWith('/playlist')) return { isList: true, isMix: false };
  } catch {}
  return { isList: false, isMix: false };
}

function normalizeYTEntry(e) {
  const id = e.id || '';
  const url =
    e.webpage_url ||
    (e.url && /^https?:\/\//i.test(e.url) ? e.url : id ? `https://www.youtube.com/watch?v=${id}` : null);
  const thumbnail =
    e.thumbnail ||
    (Array.isArray(e.thumbnails) && e.thumbnails.length > 0 ? e.thumbnails[e.thumbnails.length - 1].url : null) ||
    (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null);
  return {
    url,
    title: e.title || 'Tanpa Judul',
    uploader: e.uploader || e.channel || '',
    duration: e.duration || 0,
    thumbnail,
  };
}

async function searchYT(query) {
  const { isList, isMix } = parsePlaylistInfo(query);

  if (isList) {
    const limit = isMix ? MAX_MIX_ITEMS : MAX_PLAYLIST_ITEMS;
    const { stdout } = await execFileP(
      'yt-dlp',
      ['--flat-playlist', '--dump-single-json', '--yes-playlist', '--no-warnings', '--playlist-end', String(limit), query],
      { maxBuffer: 25 * 1024 * 1024, timeout: 45_000 }
    );
    const json = JSON.parse(stdout);
    const rawEntries = Array.isArray(json.entries) ? json.entries : [];
    const tracks = rawEntries
      .filter((e) => e && e.title && !/^\[(Deleted|Private) video\]$/i.test(e.title))
      .map(normalizeYTEntry)
      .filter((t) => Boolean(t.url));

    if (tracks.length > 0) {
      return {
        playlistTitle: json.title || (isMix ? 'YouTube Mix' : 'YouTube Playlist'),
        isMix,
        tracks,
      };
    }
  }

  const target = /^https?:\/\//i.test(query) ? query : `ytsearch1:${query}`;
  const { stdout } = await execFileP(
    'yt-dlp',
    ['--dump-single-json', '--no-playlist', '--no-warnings', target],
    { maxBuffer: 20 * 1024 * 1024, timeout: 30_000 }
  );
  const json = JSON.parse(stdout);
  const e = json.entries ? json.entries[0] : json;
  if (!e) throw new Error('Video tidak ditemukan');
  return {
    playlistTitle: null,
    isMix: false,
    tracks: [normalizeYTEntry(e)],
  };
}

async function searchLRCLIB(q) {
  const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
    headers: { 'User-Agent': 'babu-discord-bot/1.0' },
  });
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function findLyrics(query, ytTitle, duration) {
  // Kalau query berupa link, jangan dicari ke LRCLIB; cukup pakai judul video
  const isLink = /^https?:\/\//i.test(query);
  const cleaned = cleanTitle(ytTitle);
  const stripped = stripCoverTitle(ytTitle);

  const primaryTries = [...new Set([isLink ? null : query, cleaned].filter(Boolean))];
  let plainFallback = null;

  // 1. Cari lirik bertimestamp ketat (selisih durasi <= 15 detik)
  for (const q of primaryTries) {
    try {
      const data = await searchLRCLIB(q);
      if (!plainFallback) plainFallback = data.find((d) => d.plainLyrics) || null;
      const list = data.filter((d) => d.syncedLyrics);
      if (!list.length) continue;
      if (duration) list.sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration));
      const best = list[0];
      if (duration && Math.abs(best.duration - duration) > 15) continue;
      return { ...best, scale: 1 };
    } catch (err) {
      console.error('Gagal cari lirik:', err.message);
    }
  }

  // 2. Fallback untuk video cover / live / intro beda: pakai judul inti & longgarkan durasi (<= 45 detik)
  const fallbackTries = [...new Set([stripped, cleaned].filter(Boolean))];
  for (const q of fallbackTries) {
    try {
      const data = await searchLRCLIB(q);
      if (!plainFallback) plainFallback = data.find((d) => d.plainLyrics) || null;
      const list = data.filter((d) => d.syncedLyrics);
      if (!list.length) continue;
      if (duration) list.sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration));
      const best = list[0];
      if (duration && best.duration && Math.abs(best.duration - duration) > 45) continue;
      let scale = 1;
      if (duration && best.duration) {
        const ratio = duration / best.duration;
        if (ratio >= 0.85 && ratio <= 1.15) scale = ratio;
      }
      return { ...best, scale };
    } catch (err) {
      console.error('Gagal cari lirik fallback:', err.message);
    }
  }

  // 3. Fallback terakhir: lirik statis (plainLyrics) jika tersedia
  if (plainFallback) {
    return { ...plainFallback, syncedLyrics: null, scale: 1 };
  }
  return null;
}

function applyLyricsToTrack(track, lyric) {
  if (!lyric) {
    track.lines = null;
    track.plainLines = null;
    return;
  }
  if (lyric.syncedLyrics) {
    track.lines = parseLRC(lyric.syncedLyrics, lyric.scale || 1);
    track.plainLines = null;
  } else if (lyric.plainLyrics) {
    track.lines = null;
    track.plainLines = lyric.plainLyrics.split('\n').map((s) => s.trim());
  } else {
    track.lines = null;
    track.plainLines = null;
  }
  if (lyric.trackName && !track.isCover) track.title = lyric.trackName;
  if (lyric.artistName && !track.isCover) track.artist = lyric.artistName;
}

// Kirim posisi putar terkini ke Activity. Dipanggil saat audio mulai, tiap detik, dan saat pause/resume.
function pushSync() {
  if (!current) return;
  const paused = audioMixer.musicPaused || !audioMixer.musicHasStarted;
  const pos = audioMixer.musicHasStarted
    ? Math.max(0, audioMixer.musicPositionSec - PIPELINE_LATENCY_SEC)
    : 0;
  activity.sync(current.guildId, pos, paused);
}

function finishCurrent() {
  if (!current) return;
  const finished = current;
  clearInterval(finished.timer);
  audioMixer.stopMusic();
  try {
    finished.proc?.kill('SIGKILL');
  } catch {}
  activity.clear(finished.guildId);
  current = null;

  const baseTrack = {
    guildId: finished.guildId,
    channelId: finished.channelId,
    url: finished.url,
    rawTitle: finished.rawTitle,
    title: finished.title,
    artist: finished.artist,
    duration: finished.duration,
    thumbnail: finished.thumbnail,
    isCover: finished.isCover,
    lines: finished.lines,
    plainLines: finished.plainLines,
    requestedBy: finished.requestedBy,
    requestedById: finished.requestedById,
  };

  if (loopTrack) {
    musicQueue.unshift(baseTrack);
  } else if (!skipHistoryPush) {
    musicHistory.push(baseTrack);
    if (musicHistory.length > 20) musicHistory.shift();
  }
  skipHistoryPush = false;

  disableOldPanel(finished);
}

async function playNext(replyInteraction = null) {
  if (current) return;
  if (musicQueue.length === 0) return;

  const track = musicQueue.shift();
  const connection = getVoiceConnection(track.guildId);
  if (!connection) {
    musicQueue.length = 0;
    return;
  }

  try {
    // Untuk lagu dari playlist/mix, cari lirik secara lazy tepat sebelum diputar
    if (track.lines === undefined) {
      const lyric = await findLyrics(track.rawTitle || track.title, track.rawTitle || track.title, track.duration);
      applyLyricsToTrack(track, lyric);
    }

    const proc = spawn('yt-dlp', ['-f', 'bestaudio/best', '-o', '-', '--no-playlist', '--quiet', track.url], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    proc.on('error', (err) => console.error('yt-dlp error:', err.message));

    audioMixer.setMusicVolume(currentVolume);
    current = { ...track, proc, timer: null };

    const out = audioMixer.playMusic(proc.stdout);
    attachMixerToConnection(connection, out);

    const payload = buildMusicPanel(track, { paused: false });
    try {
      if (replyInteraction) {
        panelMessage = await replyInteraction.editReply(payload);
      } else if (track.channelId) {
        const ch = await client.channels.fetch(track.channelId).catch(() => null);
        if (ch?.isTextBased()) panelMessage = await ch.send(payload);
      }
    } catch (err) {
      console.error('Gagal kirim Music Panel:', err.message);
    }

    // Beri tahu Activity ada lagu baru, lalu sinkronkan posisi tiap detik
    activity.setTrack(track.guildId, {
      id: `${Date.now()}-${++trackSeq}`,
      title: track.title,
      artist: track.artist || '',
      requestedBy: track.requestedBy,
      duration: track.duration || 0,
      thumbnail: track.thumbnail || null,
      lyricOffset: LYRIC_OFFSET,
      hasLyrics: Boolean(track.lines && track.lines.length > 0),
      lines: track.lines || [],
      plainLines: track.plainLines || null,
      canPrev: musicHistory.length > 0,
    });

    const me = current;
    me.timer = setInterval(() => {
      if (current !== me) return clearInterval(me.timer);
      pushSync();
    }, 1000);
  } catch (err) {
    console.error('Gagal putar lagu:', err.message);
    finishCurrent();
    playNext();
  }
}

audioMixer.on('musicStart', () => {
  pushSync();
});

function playPreviousTrack() {
  if (!current) return null;
  const prev = musicHistory.pop();
  if (!prev) return null;
  const curTrack = {
    guildId: current.guildId,
    channelId: current.channelId,
    url: current.url,
    rawTitle: current.rawTitle,
    title: current.title,
    artist: current.artist,
    duration: current.duration,
    thumbnail: current.thumbnail,
    isCover: current.isCover,
    lines: current.lines,
    plainLines: current.plainLines,
    requestedBy: current.requestedBy,
    requestedById: current.requestedById,
  };
  loopTrack = false;
  skipHistoryPush = true;
  musicQueue.unshift(curTrack);
  musicQueue.unshift(prev);
  finishCurrent();
  playNext();
  return prev;
}

activity.setControlHandler((guildId, action) => {
  if (!current || current.guildId !== guildId) return;
  if (action === 'next') {
    loopTrack = false;
    finishCurrent();
    playNext();
  } else if (action === 'prev') {
    playPreviousTrack();
  } else if (action === 'togglePause') {
    if (audioMixer.musicPaused) audioMixer.resumeMusic();
    else audioMixer.pauseMusic();
    pushSync();
    if (panelMessage) {
      panelMessage.edit(buildMusicPanel(current, { paused: audioMixer.musicPaused })).catch(() => {});
    }
  }
});

audioMixer.on('musicEnd', () => {
  if (current) {
    finishCurrent();
    playNext();
  }
});

audioMixer.on('ttsEnd', () => {
  isSpeaking = false;
  processTTSQueue();
});

audioPlayer.on('error', (err) => {
  console.error('AudioPlayer error:', err.message);
  audioMixer.stopAll();
  if (current) {
    finishCurrent();
    playNext();
  }
  isSpeaking = false;
  processTTSQueue();
});

// ───────────────────────── Antrean TTS ─────────────────────────
const ttsQueue = [];
let isSpeaking = false;

async function processTTSQueue() {
  if (isSpeaking || ttsQueue.length === 0) return;

  const { text, guildId } = ttsQueue.shift();
  const connection = getVoiceConnection(guildId);
  if (!connection) return processTTSQueue();

  isSpeaking = true;
  try {
    const url = googleTTS.getAudioUrl(text.slice(0, 200), {
      lang: 'jw',
      slow: false,
      host: 'https://translate.google.com',
    });

    const res = await fetch(url);
    const stream = Readable.fromWeb(res.body);
    const out = audioMixer.playTTS(stream);
    attachMixerToConnection(connection, out);
  } catch (err) {
    console.error('Gagal putar TTS:', err.message);
    isSpeaking = false;
    processTTSQueue();
  }
}

function speakTTS(text, guildId) {
  ttsQueue.push({ text, guildId });
  processTTSQueue();
}

// ───────────────────────── Voice Connection ─────────────────────────
let reconnectTimer = null;

function scheduleReconnect(delayMs = 5_000) {
  if (!shouldStay || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToVC(targetChannelId);
  }, delayMs);
}

async function connectToVC(channelId = targetChannelId) {
  if (!shouldStay || !channelId) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) {
      console.log('ID yang dimasukkan bukan Voice Channel.');
      return;
    }

    const existing = getVoiceConnection(channel.guild.id);
    if (existing) {
      try {
        existing.destroy();
      } catch {}
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false, // Wajib false biar bot bisa ngomong TTS dan musik
    });

    connection.subscribe(audioPlayer);

    connection.on('error', (err) => {
      console.error('VoiceConnection error:', err.message);
      if (!shouldStay) return;
      try {
        connection.destroy();
      } catch {}
      scheduleReconnect(10_000);
    });

    connection.on(VoiceConnectionStatus.Ready, () => {
      console.log(`Berhasil stay di VC: ${channel.name}`);
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (!shouldStay) return;
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        console.log('Bot terputus dari VC, mencoba masuk lagi dalam 5 detik...');
        try {
          connection.destroy();
        } catch {}
        scheduleReconnect(5_000);
      }
    });
  } catch (err) {
    console.error('Gagal join VC:', err.message);
    scheduleReconnect(10_000);
  }
}

client.on(Events.Error, (err) => {
  console.error('Discord client error:', err.message);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

// ───────────────────────── Events ─────────────────────────
client.once(Events.ClientReady, async (c) => {
  console.log(`Login sebagai ${c.user.tag}`);

  c.user.setPresence({
    status: 'online',
    activities: [{ name: 'Jagain Streak VC 🔥', type: ActivityType.Watching }],
  });

  try {
    await c.application.commands.set(commands);
    console.log(
      'Slash commands aktif: /activity /join /leave /lirik /play /skip /stop /pause /resume /queue (+ Entry Point launch)'
    );
  } catch (err) {
    console.error('Gagal mendaftarkan command:', err.message);
  }

  connectToVC(targetChannelId);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isButton() && interaction.customId.startsWith('music_')) {
    if (interaction.customId === 'music_activity') {
      try {
        return await interaction.launchActivity();
      } catch (err) {
        console.error('Gagal membuka Activity:', err.message);
        return interaction.reply({
          content: 'Gagal membuka Activity. Pastikan Enable Activities & URL Mappings aktif.',
          flags: MessageFlags.Ephemeral,
        });
      }
    }

    if (!current) {
      return interaction.reply({
        content: 'Lagi nggak ada lagu yang diputar.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.customId === 'music_vol_down' || interaction.customId === 'music_vol_up') {
      const delta = interaction.customId === 'music_vol_up' ? 0.2 : -0.2;
      currentVolume = Math.min(2.0, Math.max(0.1, Math.round((currentVolume + delta) * 10) / 10));
      audioMixer.setMusicVolume(currentVolume);
      return interaction.update(buildMusicPanel(current, { paused: audioMixer.musicPaused }));
    }

    if (interaction.customId === 'music_pause') {
      if (audioMixer.musicPaused) audioMixer.resumeMusic();
      else audioMixer.pauseMusic();
      pushSync();
      return interaction.update(buildMusicPanel(current, { paused: audioMixer.musicPaused }));
    }

    if (interaction.customId === 'music_skip') {
      loopTrack = false;
      finishCurrent();
      playNext();
      return interaction.reply({ content: '⏭ Lagu dilewati', flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId === 'music_back') {
      const prev = playPreviousTrack();
      if (!prev) {
        return interaction.reply({ content: 'Belum ada lagu sebelumnya.', flags: MessageFlags.Ephemeral });
      }
      return interaction.reply({ content: `⏮ Memutar kembali: **${prev.title}**`, flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId === 'music_shuffle') {
      if (musicQueue.length < 2) {
        return interaction.reply({ content: 'Antrean kurang dari 2 lagu.', flags: MessageFlags.Ephemeral });
      }
      for (let i = musicQueue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [musicQueue[i], musicQueue[j]] = [musicQueue[j], musicQueue[i]];
      }
      return interaction.reply({ content: `🔀 ${musicQueue.length} lagu di antrean diacak!`, flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId === 'music_loop') {
      loopTrack = !loopTrack;
      return interaction.update(buildMusicPanel(current, { paused: audioMixer.musicPaused }));
    }

    if (interaction.customId === 'music_stop') {
      const stoppedTrack = current;
      loopTrack = false;
      musicQueue.length = 0;
      panelMessage = null;
      finishCurrent();
      return interaction.update(buildMusicPanel(stoppedTrack, { ended: true }));
    }

    if (interaction.customId === 'music_queue') {
      return interaction.reply({ embeds: [buildQueueEmbed()], flags: MessageFlags.Ephemeral });
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'activity') {
    try {
      return await interaction.launchActivity();
    } catch (err) {
      console.error('Gagal membuka Activity:', err.message);
      return interaction.reply({
        content:
          'Gagal membuka Activity. Pastikan **Enable Activities** dan **URL Mappings** sudah aktif di Discord Developer Portal.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  if (interaction.commandName === 'join') {
    const userVC = interaction.member.voice?.channel;
    if (!userVC) {
      return interaction.reply({
        content: 'Masuk ke Voice Channel dulu bro, baru ketik `/join`!',
        flags: MessageFlags.Ephemeral,
      });
    }

    targetChannelId = userVC.id;
    shouldStay = true;
    await connectToVC(targetChannelId);
    return interaction.reply(`Siap! Sekarang stay di **${userVC.name}** 🔥`);
  }

  if (interaction.commandName === 'leave') {
    shouldStay = false;
    loopTrack = false;
    musicQueue.length = 0;
    ttsQueue.length = 0;
    isSpeaking = false;
    finishCurrent();
    audioMixer.stopAll();
    audioPlayer.stop(true);
    const connection = getVoiceConnection(interaction.guildId);
    if (connection) connection.destroy();
    return interaction.reply('Oke bro, cabut dulu dari VC 👋');
  }

  if (interaction.commandName === 'lirik') {
    const query = interaction.options.getString('lagu');
    await interaction.deferReply();

    try {
      const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(query)}`, {
        headers: { 'User-Agent': 'babu-discord-bot/1.0' },
      });
      const data = await res.json();
      const song = data.find((item) => item.plainLyrics);

      if (!song) {
        return interaction.editReply(`Lirik buat **${query}** nggak ketemu bro 😢`);
      }

      const lyrics =
        song.plainLyrics.length > 4000
          ? song.plainLyrics.slice(0, 4000) + '\n\n...*(lirik kepanjangan)*'
          : song.plainLyrics;

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`🎵 ${song.trackName}`)
        .setAuthor({ name: song.artistName })
        .setDescription(lyrics)
        .setFooter({ text: song.albumName ? `Album: ${song.albumName}` : 'Sumber: LRCLIB' });

      return interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error('Error ambil lirik:', err.message);
      return interaction.editReply('Gagal ambil lirik, coba lagi bentar ya bro.');
    }
  }

  if (interaction.commandName === 'play') {
    const query = interaction.options.getString('query');
    const userVC = interaction.member.voice?.channel;
    if (!userVC) {
      return interaction.reply({
        content: 'Masuk ke Voice Channel dulu bro, baru ketik `/play`!',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();

    try {
      // Pastikan bot ada di VC user
      let connection = getVoiceConnection(interaction.guildId);
      if (!connection || connection.joinConfig.channelId !== userVC.id) {
        targetChannelId = userVC.id;
        shouldStay = true;
        await connectToVC(userVC.id);
        connection = getVoiceConnection(interaction.guildId);
      }
      if (!connection) return interaction.editReply('Gagal masuk ke Voice Channel 😢');
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000).catch(() => {});

      const { playlistTitle, isMix, tracks: foundTracks } = await searchYT(query);

      if (foundTracks.length > 1) {
        for (const info of foundTracks) {
          musicQueue.push({
            guildId: interaction.guildId,
            channelId: interaction.channelId,
            url: info.url,
            rawTitle: info.title,
            title: cleanTitle(info.title) || info.title,
            artist: info.uploader,
            duration: info.duration,
            thumbnail: info.thumbnail,
            isCover: /\b(cover|acoustic|live|remix)\b/i.test(info.title),
            lines: undefined, // dicari lazy saat lagu mulai diputar
            plainLines: null,
            requestedBy: interaction.member.displayName,
            requestedById: interaction.user.id,
          });
        }

        const label = isMix ? 'Mix' : 'Playlist';
        if (current) {
          if (panelMessage) {
            panelMessage.edit(buildMusicPanel(current, { paused: audioMixer.musicPaused })).catch(() => {});
          }
          return interaction.editReply(
            `📃 Menambahkan **${foundTracks.length} lagu** dari ${label} **${playlistTitle}** ke antrean!`
          );
        }

        await interaction.editReply(
          `📃 Memuat **${foundTracks.length} lagu** dari ${label} **${playlistTitle}** ke antrean!`
        );
        return playNext();
      }

      const info = foundTracks[0];
      const lyric = await findLyrics(query, info.title, info.duration);

      const track = {
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        url: info.url,
        rawTitle: info.title,
        title: cleanTitle(info.title) || info.title,
        artist: info.uploader,
        duration: info.duration,
        thumbnail: info.thumbnail,
        isCover: /\b(cover|acoustic|live|remix)\b/i.test(info.title),
        lines: null,
        plainLines: null,
        requestedBy: interaction.member.displayName,
        requestedById: interaction.user.id,
      };
      applyLyricsToTrack(track, lyric);
      musicQueue.push(track);

      if (current) {
        if (panelMessage) {
          panelMessage.edit(buildMusicPanel(current, { paused: audioMixer.musicPaused })).catch(() => {});
        }
        return interaction.editReply(`➕ Masuk antrean (#${musicQueue.length}): **${track.title}**`);
      }
      return playNext(interaction);
    } catch (err) {
      console.error('Error /play:', err.message);
      return interaction.editReply('Gagal memutar lagu. Cek dulu yt-dlp dan ffmpeg sudah terpasang ya bro.');
    }
  }

  if (interaction.commandName === 'skip') {
    if (!current) {
      return interaction.reply({ content: 'Lagi nggak ada lagu yang diputar.', flags: MessageFlags.Ephemeral });
    }
    loopTrack = false;
    finishCurrent();
    playNext();
    return interaction.reply('⏭ Lagu dilewati');
  }

  if (interaction.commandName === 'stop') {
    loopTrack = false;
    musicQueue.length = 0;
    if (current) finishCurrent();
    return interaction.reply('⏹ Musik dihentikan dan antrean dikosongkan');
  }

  if (interaction.commandName === 'pause') {
    if (!current) {
      return interaction.reply({ content: 'Lagi nggak ada lagu yang diputar.', flags: MessageFlags.Ephemeral });
    }
    audioMixer.pauseMusic();
    pushSync();
    if (panelMessage) panelMessage.edit(buildMusicPanel(current, { paused: true })).catch(() => {});
    return interaction.reply('⏸ Dijeda');
  }

  if (interaction.commandName === 'resume') {
    if (!current) {
      return interaction.reply({ content: 'Lagi nggak ada lagu yang diputar.', flags: MessageFlags.Ephemeral });
    }
    audioMixer.resumeMusic();
    pushSync();
    if (panelMessage) panelMessage.edit(buildMusicPanel(current, { paused: false })).catch(() => {});
    return interaction.reply('▶ Dilanjutkan');
  }

  if (interaction.commandName === 'queue') {
    if (!current && musicQueue.length === 0) {
      return interaction.reply({ content: 'Antrean musik lagi kosong bro.', flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({ embeds: [buildQueueEmbed()] });
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  // 1. Kalau bot sendiri dipindah ke VC lain, balikin ke VC target
  if (newState.id === client.user.id) {
    if (shouldStay && newState.channelId && newState.channelId !== targetChannelId) {
      console.log('Bot dipindah ke VC lain, kembali ke VC target...');
      setTimeout(() => connectToVC(targetChannelId), 3_000);
    }
    return;
  }

  // 2. Sapaan TTS otomatis saat member (bukan bot) baru masuk ke VC target
  if (newState.member?.user?.bot) return;

  const baruMasuk = oldState.channelId !== targetChannelId && newState.channelId === targetChannelId;

  if (baruMasuk) {
    const nama = newState.member.displayName.replace(/[^\p{L}\p{N}\s]/gu, '').trim() || 'kawan';
    console.log(`Menunggu 1 detik sebelum menyapa ${nama}...`);

    setTimeout(() => {
      // Cek lagi biar nggak nyapa kalau orangnya langsung cabut sebelum 1 detik
      if (newState.member.voice?.channelId === targetChannelId) {
        speakTTS(`Halo ${nama}, selamat datang!`, newState.guild.id);
      }
    }, 1_000);
  }
});

client.login(TOKEN);