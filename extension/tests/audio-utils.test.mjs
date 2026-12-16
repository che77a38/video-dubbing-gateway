import { describe, it, expect, beforeAll } from "vitest";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

describe("lib/audio-utils.js — pure helpers", () => {
  let api;
  let window;

  beforeAll(async () => {
    ({ window } = await createSandboxWindow());
    loadService("lib/audio-utils.js", window);
    api = window.LumeoAudioUtils;
  });

  it("publishes the expected helper surface", () => {
    expect(api.__loaded).toBe(true);
    expect(typeof api.captureWithRetry).toBe("function");
    expect(typeof api.webmBlobToWav).toBe("function");
    expect(typeof api.audioBufferToWavBlob).toBe("function");
    expect(typeof api.downmixAndResample).toBe("function");
    expect(typeof api.pickRecorderMime).toBe("function");
  });

  it("asks in one place whether the speed is the user's own", () => {
    // The gateway is told how fast the speech should be. Whether that
    // speed is the user's own or the one the session picked is one
    // question, and it is asked in one place, so that the answer cannot
    // be one thing in the options page and another in the pipeline.
    expect(typeof api.isManualSpeechSpeed).toBe("function");
    expect(typeof api.manualSpeechSpeed).toBe("function");

    // Auto: the session's own speed, and the gateway is told nothing
    // about a speed the user did not choose.
    expect(api.isManualSpeechSpeed({ ttsSpeedMode: "auto" })).toBe(false);
    expect(api.manualSpeechSpeed({ ttsSpeedMode: "auto", ttsSpeed: 1.5 })).toBe(0);

    // Manual: the user's number, held inside the range a voice can take.
    expect(api.isManualSpeechSpeed({ ttsSpeedMode: "manual" })).toBe(true);
    expect(api.manualSpeechSpeed({ ttsSpeedMode: "manual", ttsSpeed: 1.5 })).toBe(1.5);
    expect(api.manualSpeechSpeed({ ttsSpeedMode: "manual", ttsSpeed: 0.1 })).toBe(0.5);
    expect(api.manualSpeechSpeed({ ttsSpeedMode: "manual", ttsSpeed: 9 })).toBe(2);
  });

  it("asks an address whether it answers, and says why when it does not", async () => {
    // The gateway says which addresses exist. It does not say which of
    // them can be reached from here: it answers that question by the
    // network it sees the caller in, and a request that came through the
    // tunnel looks like it came from the tunnel.
    const asked = [];
    const fake = async (url) => {
      asked.push(url);
      if (url.includes("192.168.31.188")) return { ok: true, status: 200 };
      if (url.includes("100.66.132.24")) return { ok: false, status: 403 };
      throw new Error("连不上");
    };
    expect(await api.askAnAddress("http://192.168.31.188:8000/v1", {}, fake)).toEqual({
      answers: true, why: "",
    });
    expect(await api.askAnAddress("http://100.66.132.24:8000/v1", {}, fake)).toEqual({
      answers: false, why: "返回 403",
    });
    expect(await api.askAnAddress("http://10.0.0.1:8000/v1", {}, fake)).toEqual({
      answers: false, why: "连不上",
    });
    // The address is asked at its health, not at its root.
    expect(asked[0]).toContain("/health");
  });

  it("holds the picture back even when the browser refuses the rate", () => {
    // Chrome refuses a playback rate below 0.0625 and throws when one is
    // asked for. The picture must still be held back: if the rate is
    // dropped the dub can never catch up with the picture, the original
    // audio keeps playing over the top, and nothing is heard at all.
    let applied = 1;
    const video = {
      set playbackRate(value) {
        if (value < 0.0625) throw new Error("not in the supported playback range");
        applied = value;
      },
      get playbackRate() {
        return applied;
      },
    };
    const taken = api.setPlaybackRate(video, 0.03);
    expect(taken).toBeGreaterThanOrEqual(0.0625);
    expect(taken).toBeLessThan(1);
  });

  it("keeps a rate the browser accepts", () => {
    const video = { playbackRate: 1 };
    expect(api.setPlaybackRate(video, 0.8)).toBe(0.8);
    expect(api.setPlaybackRate(video, 99)).toBeLessThanOrEqual(16);
  });

  it("falls back to the slowest rate a browser accepts when it refuses one", () => {
    // A browser that refuses the rate outright leaves the picture running
    // at its own speed, and the dub can never catch up with it. The
    // slowest rate the browser does accept is used instead.
    //
    // The browser here refuses every rate, so the fallback is what is
    // left.
    let applied = 1;
    const video = {
      set playbackRate(value) {
        if (value < 0.0625) throw new Error("not in the supported playback range");
        applied = value;
      },
      get playbackRate() {
        return applied;
      },
    };
    // The rate is inside the range the browser accepts, so it is asked
    // for as it is.
    expect(api.setPlaybackRate(video, 0.0625)).toBe(0.0625);
    expect(applied).toBe(0.0625);

    // A browser that refuses even the slowest rate it accepts leaves the
    // picture running at its own speed, which is the failure that hides.
    // Nothing can be done about that, and the caller is told so.
    const asked = [];
    const stubborn = {
      set playbackRate(value) {
        asked.push(value);
        throw new Error("refused");
      },
      get playbackRate() { return 1; },
    };
    api.setPlaybackRate(stubborn, 0.5);
    // The slowest rate a browser accepts was asked for as well.
    expect(asked).toContain(0.0625);
  });

  it("writes down the rate that was asked for and the one that was used", async () => {
    // A rate that was asked for and not taken is worth knowing about: a
    // picture running at full speed is not the same as a picture held
    // back, and only the value the browser ended up with says which
    // happened.
    const seen = [];
    const previous = window.chrome;
    window.chrome = {
      storage: {
        local: {
          get: (_keys, callback) => callback({ lumeoPlaybackRates: [] }),
          set: (values) => seen.push(values),
        },
      },
    };
    try {
      const video = { playbackRate: 1 };
      api.setPlaybackRate(video, 0.8);
      // The rate is written down from a callback, so the test waits for
      // the turn of the event loop that the callback comes on.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      window.chrome = previous;
    }
    const written = seen.find((entry) => entry && entry.lumeoPlaybackRates);
    expect(written).toBeTruthy();
    expect(written.lumeoPlaybackRates.length).toBeGreaterThan(0);
    const last = written.lumeoPlaybackRates[written.lumeoPlaybackRates.length - 1];
    expect(Number(last.wanted)).toBe(0.8);
    expect(Number(last.applied)).toBe(0.8);
  });

  it("measures how long the sound of a recording is", async () => {
    // The sound is not as long as the recording took: the sound is
    // stretched when the picture is held back. The timings the recogniser
    // gives are counted in the sound, so its length has to be known.
    expect(typeof api.soundLengthMs).toBe("function");

    const previous = window.AudioContext;
    window.AudioContext = class {
      constructor() {
        this.currentTime = 0;
        this.state = "running";
      }
      async decodeAudioData() {
        return { duration: 12.34 };
      }
      close() { return Promise.resolve(); }
    };
    try {
      const length = await api.soundLengthMs({ size: 10, arrayBuffer: async () => new ArrayBuffer(10) });
      expect(length).toBe(12340);
    } finally {
      window.AudioContext = previous;
    }
  });

  it("downmixAndResample halves the buffer when target rate is half the source rate", () => {
    const srcRate = 32000;
    const targetRate = 16000;
    const samples = new Float32Array(1000);
    for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin(i / 50);
    const audioBuf = {
      sampleRate: srcRate,
      numberOfChannels: 1,
      length: samples.length,
      getChannelData: () => samples,
    };
    const out = api.downmixAndResample(audioBuf, targetRate);
    expect(out.length).toBe(Math.floor(samples.length / 2));
  });

  it("downmixAndResample averages stereo channels to mono", () => {
    const left = new Float32Array([1, 1, 1, 1]);
    const right = new Float32Array([-1, -1, -1, -1]);
    const audioBuf = {
      sampleRate: 16000,
      numberOfChannels: 2,
      length: 4,
      getChannelData: (ch) => (ch === 0 ? left : right),
    };
    const out = api.downmixAndResample(audioBuf, 16000);
    expect(Array.from(out)).toEqual([0, 0, 0, 0]);
  });

  it("audioBufferToWavBlob emits a WAV with the correct RIFF header", async () => {
    const samples = new Float32Array(16); // 1ms at 16 kHz
    const audioBuf = {
      sampleRate: 16000,
      numberOfChannels: 1,
      length: samples.length,
      getChannelData: () => samples,
    };
    const blob = api.audioBufferToWavBlob(audioBuf);
    expect(blob.type).toBe("audio/wav");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // "RIFF....WAVEfmt "
    const header = String.fromCharCode(...bytes.slice(0, 4));
    expect(header).toBe("RIFF");
    const format = String.fromCharCode(...bytes.slice(8, 12));
    expect(format).toBe("WAVE");
    const fmt = String.fromCharCode(...bytes.slice(12, 16));
    expect(fmt).toBe("fmt ");
  });
});
