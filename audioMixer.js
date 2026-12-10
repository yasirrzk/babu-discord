// Mixer audio real-time (48kHz, stereo, s16le PCM) untuk @discordjs/voice.
// Mencampur stream musik dan TTS secara bersamaan dengan auto-ducking:
// musik otomatis mengecil halus saat TTS berbicara, lalu kembali normal saat TTS selesai.
const { Readable } = require('stream');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const ffmpegPath = require('ffmpeg-static');

const FRAME_BYTES = 3840; // 20ms @ 48000Hz * 2ch * 2bytes (s16le)
const FRAME_SAMPLES = FRAME_BYTES / 2;
const FRAME_SEC = 0.02;
const MAX_BUFFER_BYTES = FRAME_BYTES * 25; // ~500ms buffer
const LOW_WATER_BYTES = FRAME_BYTES * 10; // ~200ms resume threshold

const DUCK_MULTIPLIER = 0.25; // volume musik saat TTS berbicara (25%)
const DUCK_FADE_STEP = 0.15; // kecepatan transisi ducking per frame 20ms (~100ms total)

class PCMChannel {
  constructor(onDrainReady) {
    this.chunks = [];
    this.bufferedBytes = 0;
    this.ended = true;
    this.active = false;
    this.proc = null;
    this.pausedRead = false;
    this.onDrainReady = onDrainReady;
  }

  startFromStream(inputStream, onEnd) {
    this.stop(false);
    this.active = true;
    this.ended = false;
    this.onEnd = onEnd;

    const proc = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-f',
        's16le',
        '-ar',
        '48000',
        '-ac',
        '2',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    this.proc = proc;

    inputStream.on('error', () => {});
    proc.stdin.on('error', () => {});
    inputStream.pipe(proc.stdin);

    proc.stdout.on('data', (chunk) => {
      if (this.proc !== proc) return;
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
      if (this.bufferedBytes >= MAX_BUFFER_BYTES && !this.pausedRead) {
        this.pausedRead = true;
        proc.stdout.pause();
      }
      this.onDrainReady?.();
    });

    const markEnded = () => {
      if (this.proc !== proc) return;
      this.ended = true;
      this.onDrainReady?.();
    };
    proc.stdout.on('end', markEnded);
    proc.on('close', markEnded);
    proc.on('error', markEnded);
  }

  readFrame() {
    if (!this.active) return null;
    if (this.bufferedBytes < FRAME_BYTES) {
      if (!this.ended) return null; // tunggu data dari ffmpeg
      if (this.bufferedBytes === 0) {
        this._finish();
        return null;
      }
      // Sisa kurang dari 1 frame di akhir stream: pad dengan 0,
      // tandai selesai setelah frame ini dikirim ke output.
      const out = Buffer.alloc(FRAME_BYTES);
      let offset = 0;
      while (this.chunks.length > 0) {
        const c = this.chunks.shift();
        c.copy(out, offset);
        offset += c.length;
      }
      this.bufferedBytes = 0;
      this.active = false;
      this.proc = null;
      this.pausedRead = false;
      const cb = this.onEnd;
      this.onEnd = null;
      if (cb) queueMicrotask(cb);
      return out;
    }

    const out = Buffer.allocUnsafe(FRAME_BYTES);
    let offset = 0;
    while (offset < FRAME_BYTES) {
      const head = this.chunks[0];
      const need = FRAME_BYTES - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        this.chunks[0] = head.subarray(need);
        offset += need;
      }
    }
    this.bufferedBytes -= FRAME_BYTES;

    if (this.pausedRead && this.bufferedBytes <= LOW_WATER_BYTES && this.proc?.stdout) {
      this.pausedRead = false;
      this.proc.stdout.resume();
    }

    return out;
  }

  _finish() {
    const cb = this.onEnd;
    this.active = false;
    this.ended = true;
    this.onEnd = null;
    this.proc = null;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.pausedRead = false;
    cb?.();
  }

  stop(triggerEnd = false) {
    const proc = this.proc;
    const cb = triggerEnd ? this.onEnd : null;
    this.proc = null;
    this.active = false;
    this.ended = true;
    this.onEnd = null;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.pausedRead = false;
    if (proc) {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }
    cb?.();
  }
}

class AudioMixer extends EventEmitter {
  constructor() {
    super();
    this.musicVolume = 1.0;
    this.ttsVolume = 1.15;
    this.musicPaused = false;
    this.musicHasStarted = false;
    this.musicPositionSec = 0;
    this.duckGain = 1.0;

    this.output = null;
    this.reading = false;
    this.tickTimer = null;

    this.music = new PCMChannel(() => this._pump());
    this.tts = new PCMChannel(() => this._pump());
  }

  get isMusicActive() {
    return this.music.active;
  }

  get isMusicPlaying() {
    return this.music.active && !this.musicPaused;
  }

  get isTTSActive() {
    return this.tts.active;
  }

  setMusicVolume(vol) {
    this.musicVolume = Math.min(2.0, Math.max(0.1, vol));
  }

  pauseMusic() {
    if (!this.music.active) return;
    this.musicPaused = true;
  }

  resumeMusic() {
    if (!this.music.active) return;
    this.musicPaused = false;
    this._pump();
  }

  playMusic(inputStream) {
    this.musicPaused = false;
    this.musicHasStarted = false;
    this.musicPositionSec = 0;
    this.music.startFromStream(inputStream, () => {
      this.musicHasStarted = false;
      this.emit('musicEnd');
      this._checkIdle();
    });
    return this._ensureOutput();
  }

  stopMusic() {
    this.musicPaused = false;
    this.musicHasStarted = false;
    this.musicPositionSec = 0;
    this.music.stop(false);
    this._checkIdle();
  }

  playTTS(inputStream) {
    this.tts.startFromStream(inputStream, () => {
      this.emit('ttsEnd');
      this._checkIdle();
    });
    return this._ensureOutput();
  }

  stopTTS() {
    this.tts.stop(false);
    this._checkIdle();
  }

  stopAll() {
    this.stopMusic();
    this.stopTTS();
    this._closeOutput();
  }

  _ensureOutput() {
    if (this.output && !this.output.destroyed) {
      this._pump();
      return { stream: this.output, isNew: false };
    }

    const stream = new Readable({
      highWaterMark: FRAME_BYTES * 4,
      read: () => {
        this.reading = true;
        this._pump();
      },
    });
    stream.on('close', () => {
      if (this.output === stream) {
        this.output = null;
        this.reading = false;
        this._clearTick();
      }
    });

    this.output = stream;
    this.reading = true;
    this._pump();
    return { stream, isNew: true };
  }

  _clearTick() {
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
  }

  _checkIdle() {
    if (!this.music.active && !this.tts.active) {
      this._closeOutput();
    }
  }

  _closeOutput() {
    this._clearTick();
    if (this.output && !this.output.destroyed) {
      const out = this.output;
      this.output = null;
      this.reading = false;
      out.push(null);
    }
  }

  _pump() {
    if (!this.output || this.output.destroyed || !this.reading) return;
    this._clearTick();

    while (this.reading && this.output && !this.output.destroyed) {
      const wantMusic = this.music.active && !this.musicPaused;
      const wantTTS = this.tts.active;

      if (!wantMusic && !wantTTS) {
        // Kalau musik cuma sedang di-pause (masih aktif), jangan tutup stream,
        // cukup berhenti mendorong frame sementara sampai di-resume atau ada TTS.
        if (!this.music.active && !this.tts.active) {
          this._closeOutput();
        }
        return;
      }

      const musicReady = !wantMusic || this.music.bufferedBytes >= FRAME_BYTES || this.music.ended;
      const ttsReady = !wantTTS || this.tts.bufferedBytes >= FRAME_BYTES || this.tts.ended;

      // Kalau salah satu belum punya 1 frame penuh tapi yang lain sudah siap,
      // tetap lanjutkan yang sudah siap agar audio tidak macet.
      if (!musicReady && !ttsReady) {
        this.tickTimer = setTimeout(() => this._pump(), 10);
        return;
      }

      const musicFrame = wantMusic && musicReady ? this.music.readFrame() : null;
      const ttsFrame = wantTTS && ttsReady ? this.tts.readFrame() : null;

      if (!musicFrame && !ttsFrame) {
        if (!this.music.active && !this.tts.active) {
          this._closeOutput();
        } else {
          this.tickTimer = setTimeout(() => this._pump(), 10);
        }
        return;
      }

      if (musicFrame) {
        if (!this.musicHasStarted) {
          this.musicHasStarted = true;
          this.emit('musicStart');
        }
        this.musicPositionSec += FRAME_SEC;
      }

      // Smooth ducking: mengecilkan musik saat TTS berbicara
      const targetDuck = ttsFrame ? DUCK_MULTIPLIER : 1.0;
      if (this.duckGain < targetDuck) {
        this.duckGain = Math.min(targetDuck, this.duckGain + DUCK_FADE_STEP);
      } else if (this.duckGain > targetDuck) {
        this.duckGain = Math.max(targetDuck, this.duckGain - DUCK_FADE_STEP);
      }

      const mGain = this.musicVolume * this.duckGain;
      const tGain = this.ttsVolume;
      const mixed = Buffer.allocUnsafe(FRAME_BYTES);

      for (let i = 0; i < FRAME_SAMPLES; i++) {
        const byteIdx = i * 2;
        const mSample = musicFrame ? musicFrame.readInt16LE(byteIdx) * mGain : 0;
        const tSample = ttsFrame ? ttsFrame.readInt16LE(byteIdx) * tGain : 0;
        let sum = Math.round(mSample + tSample);
        if (sum > 32767) sum = 32767;
        else if (sum < -32768) sum = -32768;
        mixed.writeInt16LE(sum, byteIdx);
      }

      if (!this.output || this.output.destroyed) return;
      const canContinue = this.output.push(mixed);
      if (!this.music.active && !this.tts.active) {
        this._closeOutput();
        return;
      }
      if (!canContinue) {
        this.reading = false;
        return;
      }
    }
  }
}

module.exports = { AudioMixer };
