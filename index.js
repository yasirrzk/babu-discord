require('dotenv').config();
const { Readable } = require('stream');
const {
  Client,
  Events,
  GatewayIntentBits,
  ChannelType,
  ActivityType,
  SlashCommandBuilder,
  EmbedBuilder,
} = require('discord.js');
const {
  joinVoiceChannel,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
} = require('@discordjs/voice');
const googleTTS = require('google-tts-api');

const TOKEN = process.env.DISCORD_TOKEN;
let targetChannelId = '1372568709021044761';
let shouldStay = true;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const commands = [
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
];

// Audio Player & Antrean TTS
const audioPlayer = createAudioPlayer();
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
    const resource = createAudioResource(stream);

    connection.subscribe(audioPlayer);
    audioPlayer.play(resource);
  } catch (err) {
    console.error('Gagal putar TTS:', err.message);
    isSpeaking = false;
    processTTSQueue();
  }
}

audioPlayer.on(AudioPlayerStatus.Idle, () => {
  isSpeaking = false;
  processTTSQueue();
});

audioPlayer.on('error', (err) => {
  console.error('AudioPlayer error:', err.message);
  isSpeaking = false;
  processTTSQueue();
});

function speakTTS(text, guildId) {
  ttsQueue.push({ text, guildId });
  processTTSQueue();
}

async function connectToVC(channelId = targetChannelId) {
  if (!shouldStay || !channelId) return;

  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) {
      console.log('ID yang dimasukkan bukan Voice Channel.');
      return;
    }

    const existing = getVoiceConnection(channel.guild.id);
    if (existing) existing.destroy();

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false, // Wajib false biar bot bisa ngomong TTS
    });

    connection.subscribe(audioPlayer);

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
        connection.destroy();
        if (shouldStay) setTimeout(() => connectToVC(targetChannelId), 5_000);
      }
    });
  } catch (err) {
    console.error('Gagal join VC:', err.message);
    if (shouldStay) setTimeout(() => connectToVC(targetChannelId), 10_000);
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Login sebagai ${c.user.tag}`);

  c.user.setPresence({
    status: 'online',
    activities: [
      {
        name: 'Jagain Streak VC 🔥',
        type: ActivityType.Watching,
      },
    ],
  });

  await c.application.commands.set(commands);
  console.log('Slash commands (/join, /leave, /lirik) aktif!');

  connectToVC(targetChannelId);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'join') {
    const userVC = interaction.member.voice?.channel;
    if (!userVC) {
      return interaction.reply({
        content: 'Masuk ke Voice Channel dulu bro, baru ketik `/join`!',
        ephemeral: true,
      });
    }

    targetChannelId = userVC.id;
    shouldStay = true;
    await connectToVC(targetChannelId);
    return interaction.reply(`Siap! Sekarang stay di **${userVC.name}** 🔥`);
  }

  if (interaction.commandName === 'leave') {
    shouldStay = false;
    const connection = getVoiceConnection(interaction.guildId);
    if (connection) connection.destroy();
    return interaction.reply('Oke bro, cabut dulu dari VC 👋');
  }

  if (interaction.commandName === 'lirik') {
    const query = interaction.options.getString('lagu');
    await interaction.deferReply();

    try {
      const res = await fetch(
        `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
        { headers: { 'User-Agent': 'babu-discord-bot/1.0' } }
      );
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

  const baruMasuk =
    oldState.channelId !== targetChannelId && newState.channelId === targetChannelId;

    if (baruMasuk) {
    const nama = newState.member.displayName.replace(/[^\p{L}\p{N}\s]/gu, '').trim() || 'kawan';
    console.log(`Menunggu 1 detik sebelum menyapa ${nama}...`);

    setTimeout(() => {
      // Cek lagi biar nggak nyapa kalau orangnya langsung cabut sebelum 1 detik
      if (newState.member.voice?.channelId === targetChannelId) {
        speakTTS(`Halo ${nama}, selamat datang!`, newState.guild.id);
      }
    }, 1_000); // 1000 ms = 1 detik (ubah ke 1500 atau 2000 kalau kurang lama)
  }
});

client.login(TOKEN);