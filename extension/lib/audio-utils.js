// Lumeo audio utilities — pure leaf helpers for capturing, re-encoding, and
// downmixing the YouTube video's audio stream. Extracted from content.js so
// the Standard pipeline (and future Groq / OpenAI direct pipelines) can
// share the same WAV-encoding path and be unit-testable.
//
// Contract:
//   - No dependency on session state, overlay, or settings.
//   - Safe to load in any frame; publishes globals on window for the main
//     world content script to consume via `window.LumeoAudioUtils`.

(() => {
  "use strict";

  if (window.LumeoAudioUtils?.__loaded) return;

  // Chrome MediaRecorder only emits webm/opus or mp4; Kyma and OpenAI
  // Whisper gateways whitelist mp3/wav/m4a. So we emit what the browser
  // supports, decode it locally, and re-encode to WAV upstream.
  const DEFAULT_RECORDER_MIMES = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];

  function findVideo() {
    if (window.LumeoPlatformAdapters) {
      return window.LumeoPlatformAdapters.getAdapter().getVideoElement();
    }
    return (
      document.querySelector("video.html5-main-video") ||
      document.querySelector("video")
    );
  }

  // Playback nudge: captureStream() on a paused <video> returns a stream with
  // zero audio tracks. Kicking play() for up to 250ms lets the first track
  // attach so the caller's retry loop has something to bind to.
  function nudgePlay(video) {
    if (!video || !video.paused) return Promise.resolve();
    const p = video.play();
    if (!p?.then) return Promise.resolve();
    return Promise.race([
      p.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 250)),
    ]);
  }

  // Repeatedly try captureStream() on the YouTube video until we get an audio
  // track or time out. Returns a fresh MediaStream containing only the audio
  // tracks so the caller can dispose without touching the original video.
  async function captureWithRetry(video, timeoutMs = 9000) {
    if (
      typeof video.captureStream !== "function" &&
      typeof video.mozCaptureStream !== "function"
    ) {
      throw new Error("当前浏览器无法捕获 YouTube 音频。");
    }
    const start = Date.now();
    let lastStream;
    while (Date.now() - start < timeoutMs) {
      if (video.paused) await nudgePlay(video);
      lastStream = (video.captureStream || video.mozCaptureStream).call(video);
      if (lastStream.getAudioTracks().length) {
        lastStream.getVideoTracks().forEach((t) => t.stop());
        return new MediaStream(lastStream.getAudioTracks());
      }
      lastStream.getTracks().forEach((t) => t.stop());
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("YouTube 音频尚未就绪。请先播放，然后重新开始。");
  }

  // Count the audio that has gone into a recording.
  //
  // The recorder has no length of its own, so the samples are counted on
  // the way in: the stream is tapped with a node and the number of frames
  // it has produced is read from the audio context's clock. That number
  // says how much audio the recording holds, whatever the picture is doing,
  // so a chunk can be cut on the audio it holds rather than on the wall
  // clock.
  //
  // Returns null when the browser cannot give a count, and the caller
  // falls back to the wall clock then.
  /**
   * How many milliseconds of sound a recording holds.
   *
   * The recording is decoded to find out, because the length of the sound
   * is not the length of the recording: the sound is stretched when the
   * picture is held back, so a chunk of a picture that took thirteen
   * seconds to record holds thirteen seconds of sound.
   *
   * Zero means the length is not known, and the caller falls back to
   * another way of working it out then.
   */
  async function soundLengthMs(blob, sharedCtx) {
    try {
      if (!blob || !blob.size) return 0;
      const arrayBuf = await blob.arrayBuffer();
      let ownCtx;
      let ctx = sharedCtx;
      if (!ctx) {
        ownCtx = new (window.AudioContext || window.webkitAudioContext)();
        ctx = ownCtx;
      }
      let audioBuf;
      try {
        audioBuf = await ctx.decodeAudioData(arrayBuf);
      } finally {
        if (ownCtx) ownCtx.close().catch(() => {});
      }
      const duration = Number(audioBuf?.duration) || 0;
      return duration > 0 ? Math.round(duration * 1000) : 0;
    } catch {
      return 0;
    }
  }

  function createSampleCounter(stream, ctx) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx || !stream || !ctx) return null;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      // The analyser is not connected to the destination on purpose: the
      // audio must not be played twice. It only has to run for its clock to
      // tick.
      const start = ctx.currentTime;
      return {
        // How many seconds of audio the stream has carried so far.
        seconds: () => Math.max(0, ctx.currentTime - start),
        close: () => {
          try { source.disconnect(); } catch {}
          try { analyser.disconnect(); } catch {}
        },
      };
    } catch (err) {
      return null;
    }
  }

  function pickRecorderMime(candidates = DEFAULT_RECORDER_MIMES) {
    if (typeof MediaRecorder === "undefined") return "";
    for (const mime of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      } catch {
        // Browser rejected the mime probe; keep going.
      }
    }
    return "";
  }

  // Decode any MediaRecorder blob and re-encode as 16-bit PCM WAV @ 16 kHz
  // mono. Caller may pass a shared AudioContext to avoid allocation churn
  // across chunks; otherwise we create a short-lived one and close it.
  //
  // When the caller asks for a compressed format and the browser can
  // produce one, the audio is encoded instead of written as WAV. The
  // difference is large: five seconds of speech is 160 KB as WAV and
  // about 15 KB as Opus, and a slow link charges for every byte.
  async function webmBlobToWav(blob, sharedCtx, options = {}) {
    const arrayBuf = await blob.arrayBuffer();
    let ownCtx;
    let ctx = sharedCtx;
    if (!ctx) {
      ownCtx = new (window.AudioContext || window.webkitAudioContext)();
      ctx = ownCtx;
    }
    let audioBuf;
    try {
      audioBuf = await ctx.decodeAudioData(arrayBuf);
    } finally {
      if (ownCtx) ownCtx.close().catch(() => {});
    }
    const targetRate = options.sampleRate || 16000;
    const compressed = await encodeCompressed(audioBuf, options, targetRate);
    if (compressed) return compressed;
    return audioBufferToWavBlob(audioBuf, targetRate);
  }

  function audioBufferToWavBlob(audioBuf, targetRate = 16000) {
    // Whisper/ASR pipelines run at 16 kHz internally; higher sample rates
    // waste bandwidth without improving WER.
    const monoSamples = downmixAndResample(audioBuf, targetRate);
    const dataSize = monoSamples.length * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    let p = 0;
    function wstr(s) {
      for (let i = 0; i < s.length; i += 1) view.setUint8(p++, s.charCodeAt(i));
    }
    function w32(n) {
      view.setUint32(p, n, true);
      p += 4;
    }
    function w16(n) {
      view.setUint16(p, n, true);
      p += 2;
    }
    wstr("RIFF"); w32(36 + dataSize); wstr("WAVE");
    wstr("fmt "); w32(16); w16(1); w16(1); w32(targetRate);
    w32(targetRate * 2); w16(2); w16(16);
    wstr("data"); w32(dataSize);
    for (let i = 0; i < monoSamples.length; i += 1) {
      const s = Math.max(-1, Math.min(1, monoSamples[i]));
      view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      p += 2;
    }
    return new Blob([buffer], { type: "audio/wav" });
  }

  function downmixAndResample(audioBuf, targetRate) {
    const srcRate = audioBuf.sampleRate;
    const channels = audioBuf.numberOfChannels;
    const srcLen = audioBuf.length;
    let mono;
    if (channels === 1) {
      mono = audioBuf.getChannelData(0);
    } else {
      mono = new Float32Array(srcLen);
      for (let ch = 0; ch < channels; ch += 1) {
        const data = audioBuf.getChannelData(ch);
        for (let i = 0; i < srcLen; i += 1) mono[i] += data[i];
      }
      for (let i = 0; i < srcLen; i += 1) mono[i] /= channels;
    }
    if (srcRate === targetRate) return mono;
    // Linear resample: adequate for speech at 16 kHz target; skip heavier
    // polyphase filtering because ASR accuracy is barely affected.
    const ratio = srcRate / targetRate;
    const outLen = Math.floor(srcLen / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const src = i * ratio;
      const i0 = Math.floor(src);
      const i1 = Math.min(i0 + 1, srcLen - 1);
      const f = src - i0;
      out[i] = mono[i0] * (1 - f) + mono[i1] * f;
    }
    return out;
  }

  // Chrome refuses a playback rate outside the range the media element
  // supports, and the lowest rate it accepts is 0.0625. Asking for
  // anything slower throws, which used to be swallowed: the picture was
  // never held back, the dub could never catch up with it, and the
  // original audio kept playing over the top.
  const MIN_PLAYBACK_RATE = 0.0625;

  /**
   * Set the playback rate of a media element, staying inside the range
   * the browser accepts.
   *
   * Returns the rate that was actually applied. A request for a rate the
   * browser refuses is brought up to the nearest one it allows rather
   * than being dropped, so the picture is always held back by something.
   */
  function setPlaybackRate(video, rate) {
    if (!video) return null;
    let wanted = Number(rate);
    if (!Number.isFinite(wanted)) return null;
    wanted = Math.max(MIN_PLAYBACK_RATE, Math.min(16, wanted));
    try {
      video.playbackRate = wanted;
      const applied = Number(video.playbackRate);
      // The browser may take a rate and then hold a different one. A rate
      // that was not applied is worth knowing about, so it is recorded for
      // a test to look at: a picture running at full speed is not the same
      // as a picture held back, and only the value the browser ended up
      // with says which happened.
      if (Number.isFinite(applied)) {
        try {
          if (typeof chrome !== "undefined" && chrome.storage?.local) {
            chrome.storage.local.get(["lumeoPlaybackRates"], (found) => {
              const seen = Array.isArray(found?.lumeoPlaybackRates)
                ? found.lumeoPlaybackRates : [];
              seen.push({ wanted, applied, at: Date.now() });
              // Only the last hundred are of any use.
              chrome.storage.local.set({ lumeoPlaybackRates: seen.slice(-100) });
            });
          }
        } catch {}
      }
      return applied;
    } catch (err) {
      // The browser refused this rate outright. The slowest rate it does
      // accept is tried instead, so the picture is still held back: a
      // picture running at full speed is worse than a slow one, because the
      // dub can never catch up with it.
      try {
        video.playbackRate = MIN_PLAYBACK_RATE;
        return Number(video.playbackRate);
      } catch (err2) {
        return null;
      }
    }
  }

  // Record the audio in a smaller form.
  //
  // The recorder writes a fixed bit rate whatever the audio coming in
  // looks like, so a track that is still at the video's own rate produces
  // a file several times larger than the recogniser needs.
  //
  // The bit rate can be set, but only on a stream the browser has
  // processed: asking the recorder for a small rate on the raw track
  // gives an empty file. So the track goes through an audio context of
  // our own first, and the rate is asked for on the way out.
  //
  // The recording is given its own context rather than the one the dubbing
  // plays through, so the two do not share a clock.
  //
  // Returns null when the browser will not do it, and the caller records
  // the track as it is then.
  async function createCompressedStream(stream, { sampleRate = 16000, bitrate = 24000 } = {}) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx || !stream) return null;
      const ctx = new AudioCtx({ sampleRate });
      const source = ctx.createMediaStreamSource(stream);
      const dest = ctx.createMediaStreamDestination();
      source.connect(dest);
      // A short wait lets the graph settle, so the first frames are not lost.
      await new Promise((r) => setTimeout(r, 200));
      return { stream: dest.stream, ctx, bitrate };
    } catch (err) {
      return null;
    }
  }

  /**
   * Whether the speed is the user's own.
   *
   * The old setting was a number on its own, and it is a manual speed
   * when it is there and no mode was chosen. Two places used to ask
   * this question in two ways, and they did not always agree.
   */
  function isManualSpeechSpeed(settings = {}) {
    const legacy = Number(settings.ttsRate);
    return settings.ttsSpeedMode === "manual"
      || (!settings.ttsSpeedMode && Number.isFinite(legacy) && legacy > 0);
  }

  /**
   * The speed that reaches the gateway, or nothing.
   *
   * Only a manual speed reaches it. In the automatic mode the speed is
   * decided per line when it is played, and putting it into the
   * synthesis would throw the cache away for every line.
   */
  function manualSpeechSpeed(settings = {}) {
    if (!isManualSpeechSpeed(settings)) return 0;
    const legacy = Number(settings.ttsRate);
    const manual = Number(settings.ttsSpeed) > 0 ? Number(settings.ttsSpeed) : legacy;
    if (!Number.isFinite(manual) || manual <= 0) return 0;
    return Math.min(2, Math.max(0.5, manual));
  }

  /**
   * Ask one address of the gateway whether it answers.
   *
   * The gateway says which addresses exist. It does not say which of
   * them can be reached from here: it answers that question by the
   * network it sees the caller in, and a request that came through the
   * tunnel looks like it came from the tunnel.
   *
   * So the address is asked. An address that does not answer is out of
   * reach from here, whatever the list of the gateway says.
   */
  async function askAnAddress(address, headers = {}, fetchImpl = null) {
    const health = address.endsWith("/health") ? address : `${address.replace(/\/v1$/, "")}/health`;
    const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);
    if (!doFetch) return { answers: false, why: "问不了" };
    try {
      const response = await doFetch(health, {
        headers,
        cache: "no-store",
        signal: typeof AbortSignal !== "undefined" ? AbortSignal.timeout(4000) : undefined,
      });
      if (response.ok) return { answers: true, why: "" };
      return { answers: false, why: `返回 ${response.status}` };
    } catch {
      return { answers: false, why: "连不上" };
    }
  }

  window.LumeoAudioUtils = {
    askAnAddress,
    __loaded: true,
    DEFAULT_RECORDER_MIMES,
    MIN_PLAYBACK_RATE,
    isManualSpeechSpeed,
    manualSpeechSpeed,
    createCompressedStream,
    setPlaybackRate,
    createSampleCounter,
    findVideo,
    nudgePlay,
    captureWithRetry,
    pickRecorderMime,
    webmBlobToWav,
    soundLengthMs,
    audioBufferToWavBlob,
    downmixAndResample,
  };
})();
