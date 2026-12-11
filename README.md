<div align="center">

<br />

# ✦ AJUDAN

**Discord Voice Companion · Music · Auto-Ducking TTS · Synced Lyrics Activity**

<p>
  <img src="https://img.shields.io/badge/Node.js-18%2B-111214?style=flat-square&logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/discord.js-v14-111214?style=flat-square&logo=discord&logoColor=white" alt="discord.js" />
  <img src="https://img.shields.io/badge/Vite-Activity%20Client-111214?style=flat-square&logo=vite&logoColor=white" alt="Vite" />
  <img src="https://img.shields.io/badge/Lyrics-LRCLIB-111214?style=flat-square" alt="LRCLIB" />
</p>

<br />

*Bot Discord yang menjaga Voice Channel tetap hidup — memutar musik dari YouTube lengkap dengan panel interaktif, menyapa member yang masuk tanpa mematikan lagu, dan menampilkan lirik tersinkronisasi langsung di dalam Discord Activity.*

<br />

</div>

---

## Fitur Utama

- **Voice Guardian (24/7 Stay & Auto-Reconnect)**
  Tetap berada di Voice Channel target, otomatis kembali jika dipindahkan, serta tahan terhadap gangguan jaringan atau restart server voice Discord (`error` / `521` auto-recovery).

- **Real-Time Audio Mixer & Auto-Ducking TTS**
  Menyapa member baru yang masuk ke Voice Channel dengan Google TTS secara bersamaan saat musik sedang diputar. Volume musik otomatis mengecil halus ke `25%` selama sapaan berlangsung, lalu kembali normal secara mulus.

- **YouTube Music, Playlist & Mix + Music Panel**
  Mendukung pencarian judul, link YouTube tunggal, **YouTube Playlist** (hingga 50 lagu), dan **YouTube Mix** (hingga 25 lagu). Dilengkapi embed **Music Panel** interaktif di chat dengan tombol:
  `Down` · `Back` · `Pause / Resume` · `Skip` · `Up` · `Shuffle` · `Loop` · `Stop` · `Queue` · `Activity`

- **Discord Activity — Synced Lyrics**
  Halaman lirik real-time dengan latar cover album *ambient blur*, tipografi rata kiri yang bersih, sinkronisasi otomatis lewat WebSocket, dan tombol geser offset `±0.5s` per lagu.

---

## Daftar Command

| Command | Deskripsi |
| :--- | :--- |
| `/play <query>` | Putar lagu dari judul, link YouTube, YouTube Playlist, atau YouTube Mix |
| `/activity` | Buka tampilan lirik Discord Activity langsung dari chat |
| `/queue` | Lihat lagu yang sedang diputar, daftar antrean, dan total durasi |
| `/pause` / `/resume` | Jeda atau lanjutkan lagu yang sedang diputar |
| `/skip` | Lewati lagu saat ini ke antrean berikutnya |
| `/stop` | Hentikan pemutaran musik dan kosongkan antrean |
| `/lirik <lagu>` | Cari dan tampilkan lirik lagu di chat lewat LRCLIB |
| `/join` | Pindahkan Ajudan untuk stay di Voice Channel kamu saat ini |
| `/leave` | Keluarkan Ajudan dari Voice Channel |

---

## Prasyarat

- **Node.js** `v18+`
- **`yt-dlp`** terpasang dan tersedia di `PATH`
- **`cloudflared`** *(opsional, untuk mengekspos Discord Activity dari mesin lokal)*

---

## Instalasi & Menjalankan

### 1. Clone & install dependency

```bash
git clone https://github.com/yasirrzk/babu-discord.git
cd babu-discord
npm install
```

### 2. Konfigurasi environment

Buat file `.env` di root project:

```env
DISCORD_TOKEN=token_bot_discord_kamu
```

*(Opsional: tambahkan `PORT=3000` atau `ACTIVITY_HOST=0.0.0.0` jika dijalankan di container/VPS.)*

### 3. Build tampilan Discord Activity

```bash
npm run build
```

### 4. Jalankan bot

```bash
npm start
```

---

## Setup Discord Activity (Lokal dengan Cloudflare Tunnel)

1. Jalankan bot (`npm start`) di terminal pertama.
2. Di terminal kedua, buat tunnel HTTPS ke port `3000`:
   ```bash
   cloudflared tunnel --url http://127.0.0.1:3000
   ```
3. Buka **Discord Developer Portal** → pilih aplikasi **Ajudan**:
   - **Activities → Settings**: aktifkan **Enable Activities**, lalu centang **Supported Platforms** (`Web`, `Desktop`, `iOS`, `Android`).
   - **Activities → URL Mappings**: atur Prefix `/` ke domain `xxxx.trycloudflare.com` (**tanpa `https://`**), lalu klik **Save Changes**.
4. Masuk ke Voice Channel, jalankan `/play`, lalu klik ikon roket (**Activities**) atau ketik `/activity`.

> **Tip pengujian cepat tanpa Discord:** buka `http://127.0.0.1:3000/?guild=<GUILD_ID>` di browser saat bot berjalan.

---

## Struktur Project

```text
.
├── index.js            # Core bot Discord, slash commands, music queue & Music Panel
├── audioMixer.js       # Real-time PCM 48kHz stereo mixer (musik + TTS auto-ducking)
├── activityServer.js   # HTTP server static client, /cover proxy & WebSocket /ws
├── client/             # Frontend Discord Activity (Vite + Embedded App SDK)
│   ├── index.html
│   ├── vite.config.mjs
│   └── src/
│       ├── main.js     # WebSocket sync, DiscordSDK & lyrics controller
│       └── style.css   # Ambient cover backdrop & minimal lyrics theme
└── package.json
```

---

<div align="center">
  <sub>Built with <code>discord.js</code> · <code>@discordjs/voice</code> · <code>yt-dlp</code> · <code>LRCLIB</code></sub>
  <br />
  <sub>© 2026 Yaseru &amp; Syauqi</sub>
</div>
