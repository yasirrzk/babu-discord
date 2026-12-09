require('dotenv').config();
const { Client, Events, GatewayIntentBits, ChannelType } = require('discord.js');
const {
  joinVoiceChannel,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
} = require('@discordjs/voice');

const TOKEN = process.env.DISCORD_TOKEN ;
const VOICE_CHANNEL_ID = '1372568709021044759'; 

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

async function connectToVC() {
  try {
    const channel = await client.channels.fetch(VOICE_CHANNEL_ID);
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
      selfMute: true,
    });

    connection.on(VoiceConnectionStatus.Ready, () => {
      console.log(`Berhasil stay di VC: ${channel.name}`);
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        console.log('Bot terputus dari VC, mencoba masuk lagi dalam 5 detik...');
        connection.destroy();
        setTimeout(connectToVC, 5_000);
      }
    });
  } catch (err) {
    console.error('Gagal join VC:', err.message);
    setTimeout(connectToVC, 10_000);
  }
}

client.once(Events.ClientReady, (c) => {
  console.log(`Login sebagai ${c.user.tag}`);
  connectToVC();
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user.id) return;
  if (newState.channelId && newState.channelId !== VOICE_CHANNEL_ID) {
    console.log('Bot dipindah ke VC lain, kembali ke VC target...');
    setTimeout(connectToVC, 3_000);
  }
});

client.login(TOKEN);