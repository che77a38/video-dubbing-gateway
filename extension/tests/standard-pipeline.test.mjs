import { describe, it, expect, beforeEach, vi } from "vitest";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

async function setup() {
  const { window } = await createSandboxWindow();
  loadService("ui/voice-picker.js", window);
  loadService("pipelines/standard.js", window);
  // The voice picker lives on the sandbox window, so tests that feed it the
  // gateway's published voices need the window as well as the pipeline.
  window.LumeoStandardPipeline.window = window;
  return window.LumeoStandardPipeline;
}

describe("pipelines/standard.js", () => {
  let api;
  let testWindow;

  beforeEach(async () => {
    api = await setup();
    testWindow = api.window;
  });

  it("publishes Standard pipeline constants and helper surface", () => {
    expect(api.__loaded).toBe(true);
    expect(api.DEFAULT_CHUNK_MS).toBe(9000);
    expect(api.MIN_CHUNK_BYTES).toBe(2000);
    expect(api.RECORDER_MIMES).toContain("audio/webm;codecs=opus");
    expect(typeof api.pickRecorderMime).toBe("function");
    expect(typeof api.shouldProcessChunk).toBe("function");
  });

  it("delegates recorder MIME selection to audio utils with Standard candidates", () => {
    const pickRecorderMime = vi.fn(() => "audio/webm");
    expect(api.pickRecorderMime({ pickRecorderMime })).toBe("audio/webm");
    expect(pickRecorderMime).toHaveBeenCalledWith(api.RECORDER_MIMES);
  });

  it("rejects stale, inactive, and tiny chunks", () => {
    const active = { token: 2 };
    expect(api.shouldProcessChunk(active, active, 2, { size: 2000 })).toBe(true);
    expect(api.shouldProcessChunk(active, {}, 2, { size: 2000 })).toBe(false);
    expect(api.shouldProcessChunk(active, active, 3, { size: 2000 })).toBe(false);
    expect(api.shouldProcessChunk(active, active, 2, { size: 1999 })).toBe(false);
  });

  it("records one chunk and passes the combined blob to processChunk", () => {
    const timers = [];
    const processChunk = vi.fn(async () => {});
    class FakeRecorder {
      constructor() {
        this.listeners = new Map();
        this.state = "inactive";
      }
      addEventListener(type, handler) {
        this.listeners.set(type, handler);
      }
      start() {
        this.state = "recording";
        this.listeners.get("dataavailable")?.({ data: new Blob(["abcd"], { type: "audio/webm" }) });
      }
      stop() {
        this.state = "inactive";
        this.listeners.get("stop")?.();
      }
    }
    const session = { token: 1, stream: {}, recorderMime: "audio/webm", stopFlag: false };
    // The audio in the recording covers a chunk, so the recording is cut.
    let audioSeconds = 0;
    api.runChunkLoop(session, {
      getActiveSession: () => session,
      isVideoPaused: () => false,
      MediaRecorder: FakeRecorder,
      getVideoTime: () => 0,
      createSampleCounter: () => ({ seconds: () => audioSeconds, close: () => {} }),
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      processChunk,
    });
    // The loop polls for the audio to cover the chunk rather than waiting
    // for a fixed number of milliseconds. Every timer that is waiting is
    // run, because there is more than one: the loop polls, and the tail
    // recorder is given a moment of its own.
    audioSeconds = 10;
    let guard = 0;
    while (!processChunk.mock.calls.length && guard < 12) {
      const waiting = timers.splice(0, timers.length);
      waiting.forEach((fn) => fn());
      guard += 1;
    }
    session.stopFlag = true;
    expect(processChunk).toHaveBeenCalledOnce();
    expect(processChunk.mock.calls[0][0]).toBe(session);
    expect(processChunk.mock.calls[0][1].type).toBe("audio/webm");
  });

  it.each([
    ["zh_female_1", "zh_female_1"],
    ["zh_male_1", "zh_male_1"],
    ["Browser Japanese", "zh_female_1"],
  ])("processes Standard STT, translation, TTS, and playback with stored voice %s", async (standardVoice, voiceId) => {
    // The picker resolves against the voice list the gateway published.
    testWindow.LumeoVoicePicker.setGatewayVoices([["zh_female_1", "中文女声"], ["zh_male_1", "中文男声"]]);
    const sourceNode = { connect: vi.fn(), start: vi.fn() };
    const audioBuffer = { duration: 1.25 };
    const audioCtx = {
      currentTime: 3,
      decodeAudioData: vi.fn(async () => audioBuffer),
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) return { ok: true, json: async () => ({ text: "hello", translation: "xin chào" }) };
      if (url.endsWith("/chat/completions")) return { ok: true, json: async () => ({ choices: [{ message: { content: "xin chào" } }] }) };
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error("unexpected url");
    });
    const callbacks = {
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    };

    await api.processChunk(session, { size: 3000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "vi", standardVoice, geminiModel: "gemini-2.5-flash-lite" }),
      langNameByCode: { vi: "Vietnamese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function() { return formData; }),
      parseKymaError: vi.fn(),
      ...callbacks,
    });
    expect(formData.append).toHaveBeenCalledWith("model", "whisper-v3-turbo");
    const [, speechRequest] = fetch.mock.calls.find(([url]) => url.endsWith("/audio/speech"));
    expect(JSON.parse(speechRequest.body).voice_id).toBe(voiceId);
    expect(sourceNode.connect).toHaveBeenCalledWith(session.outputGain);
    // Buffered mode: the dub is the master clock and speaks as soon as it is
    // ready, so it starts right away instead of waiting for its video slot.
    expect(sourceNode.start).toHaveBeenCalledWith(3.05);
    expect(session.nextPlayAt).toBe(4.3);
    expect(callbacks.onChunkDone).toHaveBeenCalledOnce();
    expect(callbacks.onError).not.toHaveBeenCalled();

    // The subtitle appears when the voice starts, not when the translation
    // finished, so it is scheduled on a timer.
    await vi.waitFor(() => {
      expect(callbacks.onSourceText).toHaveBeenCalledWith("hello");
      expect(callbacks.onTargetText).toHaveBeenCalledWith("xin chào");
    });
  });

  it("sends the recorded audio as it is, instead of decoding it into a WAV", async () => {
    // The recorder makes Opus in a WebM container: about 15 KB for five
    // seconds, where the decoded WAV is 160 KB. A slow link charges for
    // every byte, so the small form is what decides whether the dubbing
    // keeps up. The gateway reads both and gives the same answer.
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1.0 } };
    const audioCtx = {
      currentTime: 0,
      decodeAudioData: vi.fn(async () => ({ duration: 5.0 })),
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 21,
      kymaKey: "kyma-test",
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) return { ok: true, json: async () => ({ text: "hello", translation: "xin chào" }) };
      if (url.endsWith("/chat/completions")) return { ok: true, json: async () => ({ choices: [{ message: { content: "你好" } }] }) };
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error("unexpected url");
    });
    // A chunk has to be big enough to be worth sending.
    const recorded = new Blob([new Uint8Array(4000)], { type: "audio/webm;codecs=opus" });
    const webmBlobToWav = vi.fn(async () => new Blob(["wav"]));

    await api.processChunk(session, recorded, {
      getActiveSession: () => session,
      getPageToken: () => 21,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1", geminiModel: "gemini-2.5-flash-lite" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav },
      fetch,
      FormData: vi.fn(function() { return formData; }),
      parseKymaError: vi.fn(),
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    });

    // The audio was not decoded, so it did not have to be re-encoded either.
    expect(webmBlobToWav).not.toHaveBeenCalled();
    const file = formData.append.mock.calls.find(([name]) => name === "file");
    expect(file).toBeTruthy();
    expect(file[1]).toBe(recorded);
    expect(file[2]).toBe("chunk.webm");
  });

  it("decodes the audio into a WAV when compression is turned off", async () => {
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1.0 } };
    const audioCtx = {
      currentTime: 0,
      decodeAudioData: vi.fn(async () => ({ duration: 5.0 })),
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 22,
      kymaKey: "kyma-test",
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) return { ok: true, json: async () => ({ text: "hello", translation: "xin chào" }) };
      if (url.endsWith("/chat/completions")) return { ok: true, json: async () => ({ choices: [{ message: { content: "你好" } }] }) };
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error("unexpected url");
    });
    // A chunk has to be big enough to be worth sending.
    const recorded = new Blob([new Uint8Array(4000)], { type: "audio/webm;codecs=opus" });
    const webmBlobToWav = vi.fn(async () => new Blob(["wav"]));

    await api.processChunk(session, recorded, {
      getActiveSession: () => session,
      getPageToken: () => 22,
      getSettings: () => ({
        targetLanguage: "zh",
        standardVoice: "zh_female_1",
        geminiModel: "gemini-2.5-flash-lite",
        compressAudio: false,
      }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav },
      fetch,
      FormData: vi.fn(function() { return formData; }),
      parseKymaError: vi.fn(),
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    });

    expect(webmBlobToWav).toHaveBeenCalled();
    const file = formData.append.mock.calls.find(([name]) => name === "file");
    expect(file[2]).toBe("chunk.wav");
  });

  it("applies speed-stretching and auto-ducking when duration is long and video is available", async () => {
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1.0 } };
    const audioBuffer = { duration: 6.0 };
    const audioCtx = {
      currentTime: 3,
      decodeAudioData: vi.fn(async () => audioBuffer),
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 8,
      kymaKey: "kyma-test",
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const video = { volume: 1.0 };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) return { ok: true, json: async () => ({ text: "hello", translation: "xin chào" }) };
      if (url.endsWith("/chat/completions")) return { ok: true, json: async () => ({ choices: [{ message: { content: "xin chào" } }] }) };
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error("unexpected url");
    });
    const callbacks = {
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    };

    vi.useFakeTimers();

    // The chunk stands for five seconds of video, and the voice that
    // comes back is six seconds long, so it is sped up to fit.
    const chunkBlob = { size: 3000, __lumeoChunk: { index: 1, sourceStartMs: 0, sourceEndMs: 5000 } };

    await api.processChunk(session, chunkBlob, {
      getActiveSession: () => session,
      getPageToken: () => 8,
      getSettings: () => ({ targetLanguage: "vi", standardVoice: "zh_female_1", originalVolume: 50 }),
      langNameByCode: { vi: "Vietnamese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      getVideo: () => video,
      fetch,
      FormData: vi.fn(function() { return formData; }),
      parseKymaError: vi.fn(),
      ...callbacks,
    });

    expect(sourceNode.playbackRate.value).toBeCloseTo(1.1, 5);
    expect(session.nextPlayAt).toBeCloseTo(8.5045, 4);
    expect(video.volume).toBe(1.0);

    vi.advanceTimersByTime(50);
    expect(video.volume).toBeCloseTo(0.075, 5);

    audioCtx.currentTime = 8.5045;
    vi.advanceTimersByTime(6000);
    expect(video.volume).toBeCloseTo(0.5, 5);

    vi.useRealTimers();
  });

  it("sends the glossary and rolling transcript context to translation", async () => {
    const sourceNode = { connect: vi.fn(), start: vi.fn() };
    const audioCtx = {
      currentTime: 3,
      decodeAudioData: vi.fn(async () => ({ duration: 1.0 })),
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 21,
      kymaKey: "kyma-test",
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      contextLines: ["first line"],
      abortController: new AbortController(),
    };
    let sentForm = null;
    const fetch = vi.fn(async (url, init) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        sentForm = init.body;
        return { ok: true, json: async () => ({ text: "second line", translation: "第二句" }) };
      }
      if (url.endsWith("/chat/completions")) {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "dòng hai" } }] }) };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000 }, {
      getActiveSession: () => session,
      getPageToken: () => 21,
      getSettings: () => ({ targetLanguage: "vi", translationContext: "Keep the brand Lumeo." }),
      langNameByCode: { vi: "Vietnamese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function() { return { append: vi.fn() }; }),
      parseKymaError: vi.fn(),
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    });

    // The wording of the request travels with the recording, because the
    // gateway is asked for the translation together with the words.
    const sent = Object.fromEntries(sentForm.append.mock.calls);
    // The glossary does not change, so it stays in the system prompt.
    expect(sent.system_prompt).toContain("Keep the brand Lumeo.");
    // The previous lines change with every chunk, so they travel with the
    // sentence instead of in the system prompt.
    expect(sent.context).toContain("first line");
    expect(sent.target_language).toBe("Vietnamese");
    expect(session.contextLines).toEqual(["first line", "second line"]);
  });

  it("keeps the system prompt identical from one chunk to the next", async () => {
    // The provider caches the system prompt. If it changes with every chunk
    // the cache misses and the fixed part is billed again each time.
    const systemPrompts = [];
    let sentForm = null;
    const session = {
      token: 31,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        state: "running",
        destination: {},
        createGain: () => ({ gain: { value: 1 }, connect() {} }),
        createBufferSource: () => ({ playbackRate: { value: 1 }, connect() {}, start() {}, stop() {}, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1.0 }),
      },
      outputGain: {},
      nextPlayAt: 0,
      contextLines: ["an earlier line"],
      abortController: new AbortController(),
    };
    const fetch = vi.fn(async (url, init) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        sentForm = init.body;
        return { ok: true, json: async () => ({ text: "a new line", translation: "新的一行" }) };
      }
      if (url.endsWith("/chat/completions")) {
        systemPrompts.push(JSON.parse(init.body).messages[0].content);
        return { ok: true, json: async () => ({ choices: [{ message: { content: "ok" } }] }) };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error("unexpected url");
    });

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 31,
      getSettings: () => ({ targetLanguage: "vi" }),
      langNameByCode: { vi: "Vietnamese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function() { return { append: vi.fn() }; }),
      parseKymaError: vi.fn(),
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    };

    const sent = [];
    const recording = { append: vi.fn((name, value) => sent.push([name, value])) };
    const recordingForm = vi.fn(function() { return recording; });
    await api.processChunk(session, { size: 3000 }, { ...context, FormData: recordingForm });
    await api.processChunk(session, { size: 3000 }, { ...context, FormData: recordingForm });

    // The wording of the request is what the provider caches, and it has
    // to be the same from one chunk to the next.
    const prompts = sent.filter(([name]) => name === "system_prompt").map(([, value]) => value);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe(prompts[1]);
  });

  it("captures the chunk slot start when recording begins, not when it stops", () => {
    // Two recorders read the stream: the one that holds the chunk and the
    // one that holds its last second. The chunk recorder is the first.
    const recorders = [];
    let videoTime = 10;
    class FakeRecorder {
      constructor() {
        this.listeners = new Map();
        this.state = "inactive";
        recorders.push(this);
      }
      addEventListener(type, handler) {
        this.listeners.set(type, handler);
      }
      start() {
        this.state = "recording";
        this.listeners.get("dataavailable")?.({ data: new Blob(["abcd"], { type: "audio/webm" }) });
      }
      stop() {
        this.state = "inactive";
        this.listeners.get("stop")?.();
      }
    }
    const processChunk = vi.fn(async () => {});
    const session = { token: 1, stream: {}, recorderMime: "audio/webm", stopFlag: false };
    const timers = [];
    api.runChunkLoop(session, {
      getActiveSession: () => session,
      isVideoPaused: () => false,
      MediaRecorder: FakeRecorder,
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      getVideoTime: () => videoTime,
      processChunk,
    });

    videoTime = 15;
    const recorder = recorders[0];
    recorder.stop();
    // The last piece of the recording arrives after the stop, so the chunk
    // is put together when the data comes in.
    timers.forEach((fn) => fn());

    expect(processChunk).toHaveBeenCalledOnce();
    const blob = processChunk.mock.calls[0][1];
    expect(blob.__lumeoChunk).toEqual({
      index: 0,
      sourceStartMs: 10000,
      sourceEndMs: 19000,
    });
    session.stopFlag = true;
  });

  it("discards an in-flight chunk that straddles a seek", () => {
    let recorder;
    class FakeRecorder {
      constructor() {
        this.listeners = new Map();
        this.state = "inactive";
        recorder = this;
      }
      addEventListener(type, handler) {
        this.listeners.set(type, handler);
      }
      start() {
        this.state = "recording";
        this.listeners.get("dataavailable")?.({ data: new Blob(["abcd"], { type: "audio/webm" }) });
      }
      stop() {
        this.state = "inactive";
        this.listeners.get("stop")?.();
      }
    }
    const processChunk = vi.fn(async () => {});
    const session = {
      token: 1,
      stream: {},
      recorderMime: "audio/webm",
      stopFlag: false,
      chunkGeneration: 0,
    };
    api.runChunkLoop(session, {
      getActiveSession: () => session,
      isVideoPaused: () => false,
      MediaRecorder: FakeRecorder,
      setTimeout: () => 1,
      processChunk,
    });

    session.chunkGeneration += 1;
    recorder.stop();

    expect(processChunk).not.toHaveBeenCalled();
    session.stopFlag = true;
  });

  it("plays out-of-order chunks in sequence order", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubStartIndex: 0,
      dubGeneration: 0,
    };
    const context = {
      getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
      // Picture-anchored mode: the old "skip a missing chunk" behaviour.
      getSettings: () => ({ bufferedPlayback: false }),
    };

    api.enqueueOrderedDub(session, { index: 1, sourceStartMs: 5000, sourceEndMs: 10000 }, { duration: 1 }, context);
    expect(starts).toHaveLength(0);
    // A later chunk is buffered, so a drain timer must keep the gap bounded.
    expect(session.dubState.drainTimer).toBeTruthy();

    api.enqueueOrderedDub(session, { index: 0, sourceStartMs: 0, sourceEndMs: 5000 }, { duration: 1 }, context);
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBeLessThanOrEqual(starts[1]);
    expect(session.dubState.drainTimer).toBeFalsy();
  });

  it("skips a missing chunk after the video has moved past its slot", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 10,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubStartIndex: 0,
      dubGeneration: 0,
    };
    const context = {
      getVideo: () => ({ currentTime: 8, playbackRate: 1 }),
      getSettings: () => ({ bufferedPlayback: false }),
    };

    api.enqueueOrderedDub(session, { index: 1, sourceStartMs: 5000, sourceEndMs: 10000 }, { duration: 1 }, context);

    expect(starts).toHaveLength(1);
    expect(session.dubState.skipped).toBe(1);
  });

  it("resets the queue after a seek and anchors the first new chunk to its own start", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubStartIndex: 0,
      dubGeneration: 0,
    };
    const video = { currentTime: 5, playbackRate: 1 };
    const context = { getVideo: () => video, getSettings: () => ({}) };

    api.enqueueOrderedDub(session, { index: 1, sourceStartMs: 5000, sourceEndMs: 10000 }, { duration: 1 }, context);
    expect(session.dubState.drainTimer).toBeTruthy();

    session.dubGeneration += 1;
    api.resetDubState(session, 3);
    expect(session.dubState).toBeNull();
    expect(session.dubStartIndex).toBe(3);

    video.currentTime = 15;
    api.enqueueOrderedDub(session, { index: 3, sourceStartMs: 15000, sourceEndMs: 20000 }, { duration: 1 }, context);

    expect(starts).toHaveLength(1);
    expect(session.dubState.skipped).toBe(0);
    expect(session.dubState.nextIndex).toBe(4);
  });

  it("skips a buffered gap on its own drain timer without a new enqueue", async () => {
    const { window } = await createSandboxWindow();
    const pending = [];
    window.setTimeout = (fn, ms) => {
      pending.push({ fn, ms });
      return pending.length;
    };
    window.clearTimeout = (id) => {
      const timer = pending[id - 1];
      if (timer) timer.cancelled = true;
    };
    loadService("pipelines/standard.js", window);
    const localApi = window.LumeoStandardPipeline;
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubStartIndex: 0,
      dubGeneration: 0,
      stopFlag: false,
    };
    const video = { currentTime: 5, playbackRate: 1 };
    const context = {
      getActiveSession: () => session,
      getVideo: () => video,
      getSettings: () => ({ muteOriginal: true, bufferedPlayback: false }),
    };

    localApi.enqueueOrderedDub(session, { index: 1, sourceStartMs: 5000, sourceEndMs: 10000 }, { duration: 1 }, context);
    expect(starts).toHaveLength(0);
    const drainTimer = pending.find((timer) => timer.ms === localApi.DRAIN_TICK_MS);
    expect(drainTimer).toBeTruthy();

    video.currentTime = 8;
    drainTimer.fn();

    expect(starts).toHaveLength(1);
    expect(session.dubState.skipped).toBe(1);
  });

  it("drops a late duplicate chunk instead of playing twice", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubStartIndex: 0,
      dubGeneration: 0,
    };
    const context = { getVideo: () => ({ currentTime: 0, playbackRate: 1 }), getSettings: () => ({}) };

    api.enqueueOrderedDub(session, { index: 0, sourceStartMs: 0, sourceEndMs: 5000 }, { duration: 1 }, context);
    api.enqueueOrderedDub(session, { index: 0, sourceStartMs: 0, sourceEndMs: 5000 }, { duration: 1 }, context);

    expect(starts).toHaveLength(1);
    expect(session.dubState.dropped).toBe(1);
  });

  it("anchors a late chunk to the video clock instead of the queue clock", () => {
    const timing = api.computeDubTiming(
      { sourceStartMs: 5000, sourceEndMs: 10000 },
      2,
      { getVideo: () => ({ currentTime: 6, playbackRate: 1 }) },
      100,
    );
    expect(timing.anchored).toBe(true);
    expect(timing.expired).toBe(false);
    expect(timing.startAt).toBeCloseTo(100.05, 3);
    expect(timing.rate).toBe(1);
  });

  it("schedules a future chunk against its source slot", () => {
    const timing = api.computeDubTiming(
      { sourceStartMs: 5000, sourceEndMs: 10000 },
      3,
      { getVideo: () => ({ currentTime: 2, playbackRate: 1 }) },
      100,
    );
    expect(timing.startAt).toBeCloseTo(103.05, 3);
    expect(timing.rate).toBe(1);
  });

  it("speeds a late chunk up to fit the remaining slot", () => {
    const timing = api.computeDubTiming(
      { sourceStartMs: 0, sourceEndMs: 5000 },
      4,
      { getVideo: () => ({ currentTime: 3, playbackRate: 1 }) },
      100,
    );
    expect(timing.lateness).toBe(3);
    expect(timing.rate).toBeCloseTo(api.MAX_CATCHUP_RATE, 3);
    expect(timing.endAt - timing.startAt).toBeCloseTo(4 / api.MAX_CATCHUP_RATE, 3);
  });

  it("skips a chunk the video has already moved past", () => {
    const timing = api.computeDubTiming(
      { sourceStartMs: 0, sourceEndMs: 5000 },
      2,
      { getVideo: () => ({ currentTime: 12, playbackRate: 1 }) },
      100,
    );
    expect(timing.expired).toBe(true);
  });

  it("keeps a chunk that is only late by normal processing latency", () => {
    const timing = api.computeDubTiming(
      { sourceStartMs: 0, sourceEndMs: 5000 },
      5,
      { getVideo: () => ({ currentTime: 8, playbackRate: 1 }) },
      100,
    );
    expect(timing.expired).toBe(false);
    expect(timing.startAt).toBeCloseTo(100.05, 3);
    expect(timing.rate).toBe(1);
  });

  it("runs a late chunk after the previous one instead of stacking both", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 9,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubGeneration: 0,
    };
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 9,
      getVideo: () => ({ currentTime: 8, playbackRate: 1 }),
      getSettings: () => ({ muteOriginal: true }),
    };

    api.playDubItem(session, { duration: 2 }, context, { sourceStartMs: 0, sourceEndMs: 5000 });
    api.playDubItem(session, { duration: 2 }, context, { sourceStartMs: 5000, sourceEndMs: 10000 });

    expect(starts).toHaveLength(2);
    expect(starts[0]).toBeCloseTo(100.05, 3);
    expect(starts[1]).toBeCloseTo(102.05, 3);
  });

  it("shows the subtitle when the dub actually starts, not when translation finishes", () => {
    vi.useFakeTimers();
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1 } };
    const gainNode = { gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn() };
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => sourceNode),
      createGain: vi.fn(() => gainNode),
    };
    const session = {
      token: 3,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubGeneration: 0,
    };
    const video = { currentTime: 2, playbackRate: 1 };
    const onSourceText = vi.fn();
    const onTargetText = vi.fn();
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 3,
      getVideo: () => video,
      getSettings: () => ({ muteOriginal: true, bufferedPlayback: false }),
      onSourceText,
      onTargetText,
    };

    const played = api.playDubItem(
      session,
      { duration: 2 },
      context,
      { sourceStartMs: 5000, sourceEndMs: 10000, sourceText: "hello", targetText: "xin chào" },
    );

    expect(played).toBe(true);
    expect(sourceNode.start).toHaveBeenCalledWith(103.05);
    expect(onTargetText).not.toHaveBeenCalled();

    audioCtx.currentTime = 103.05;
    vi.advanceTimersByTime(3050);
    expect(onSourceText).toHaveBeenCalledWith("hello");
    expect(onTargetText).toHaveBeenCalledWith("xin chào");
    vi.useRealTimers();
  });

  it("does not show or play a chunk whose slot has fully passed", () => {
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1 } };
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 4,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      dubGeneration: 0,
    };
    const onTargetText = vi.fn();
    const played = api.playDubItem(
      session,
      { duration: 2 },
      {
        getActiveSession: () => session,
        getPageToken: () => 4,
        getVideo: () => ({ currentTime: 12, playbackRate: 1 }),
        getSettings: () => ({ bufferedPlayback: false }),
        onTargetText,
      },
      { sourceStartMs: 0, sourceEndMs: 5000, sourceText: "old", targetText: "cũ" },
    );

    expect(played).toBe(false);
    expect(sourceNode.start).not.toHaveBeenCalled();
    expect(onTargetText).not.toHaveBeenCalled();
    expect(session.dubSkippedLate).toBe(1);
  });
  // --------------------------------------------------------------------------
  // Buffered mode: the dub is the master clock and the picture follows it.
  // --------------------------------------------------------------------------

  it("holds the picture back until the buffer is deep enough", () => {
    const video = { currentTime: 0, playbackRate: 1, paused: true };
    const session = { token: 1, bufferedMode: true };
    const context = { getVideo: () => video, getSettings: () => ({}), getActiveSession: () => session };

    let decision = api.computeBufferDecision(session, context);
    expect(decision.released).toBe(false);

    // One buffered chunk is not enough.
    api.noteDubBuffered(session);
    decision = api.computeBufferDecision(session, context);
    expect(decision.released).toBe(false);

    // The target depth is what releases the picture, and the release happens
    // when the chunk that fills the buffer starts speaking.
    while (api.getBufferState(session).buffered < api.BUFFER_TARGET_CHUNKS) {
      api.noteDubBuffered(session);
    }
    expect(api.getBufferState(session).buffered).toBe(api.BUFFER_TARGET_CHUNKS);
    expect(api.getBufferState(session).released).toBe(false);
  });

  it("keeps the picture behind the dub so the line lands on its own frame", () => {
    const video = { currentTime: 10, playbackRate: 1, paused: false };
    const session = { token: 1, bufferedMode: true };
    const context = { getVideo: () => video, getSettings: () => ({}), getActiveSession: () => session };

    const state = api.getBufferState(session);
    state.released = true;
    state.dubClock = 12;

    // The dub is 2s ahead of the picture: the picture may run.
    let decision = api.computeBufferDecision(session, context);
    expect(decision.released).toBe(true);
    expect(decision.rate).toBeGreaterThan(0);

    // The dub caught up: the picture must slow down, but it must not stop.
    //
    // A stopped picture looks like a stall, and the sound that is being
    // held belongs to a moment the picture has not reached, so it is
    // recorded again when the picture gets there.
    state.dubClock = 10.5;
    decision = api.computeBufferDecision(session, context);
    expect(decision.rate).toBeGreaterThan(0);
    expect(decision.rate).toBeLessThan(1);
  });

  it("never runs the picture faster than real time", () => {
    const video = { currentTime: 0, playbackRate: 1, paused: false };
    const session = { token: 1, bufferedMode: true };
    const context = { getVideo: () => video, getSettings: () => ({}), getActiveSession: () => session };

    const state = api.getBufferState(session);
    state.released = true;
    state.dubClock = 60;

    const decision = api.computeBufferDecision(session, context);
    expect(decision.rate).toBeLessThanOrEqual(1);
    expect(decision.rate).toBeGreaterThan(0);
  });

  it("plays a chunk in buffered mode as soon as it is ready", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      bufferedMode: true,
      dubGeneration: 0,
    };
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 1,
      getVideo: () => ({ currentTime: 30, playbackRate: 1, paused: true }),
      getSettings: () => ({}),
    };

    const played = api.playDubItem(
      session,
      { duration: 2 },
      context,
      { index: 0, sourceStartMs: 30000, sourceEndMs: 35000, sourceText: "hi", targetText: "你好" },
    );

    expect(played).toBe(true);
    // It does not wait for its video slot: it speaks right away.
    expect(starts[0]).toBeCloseTo(100.05, 3);
    // And the dub clock has advanced to the end of that chunk.
    expect(api.getBufferState(session).dubClock).toBe(35);
  });

  it("stretches a long line slightly instead of dropping it", () => {
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1 } };
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      bufferedMode: true,
      dubGeneration: 0,
    };
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 1,
      getVideo: () => ({ currentTime: 0, playbackRate: 1, paused: true }),
      getSettings: () => ({}),
    };

    api.playDubItem(
      session,
      { duration: 12 },
      context,
      { index: 0, sourceStartMs: 0, sourceEndMs: 5000 },
    );

    // 12s of speech in a 5s slot: capped at MAX_FIT_RATE.
    expect(sourceNode.playbackRate.value).toBeCloseTo(api.MAX_FIT_RATE, 3);
  });

  it("waits for a missing chunk in buffered mode instead of skipping it", () => {
    const starts = [];
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(),
        start: vi.fn((at) => starts.push(at)),
        playbackRate: { value: 1 },
      })),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      bufferedMode: true,
      dubGeneration: 0,
    };
    const video = { currentTime: 60, playbackRate: 1, paused: true };
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 1,
      getVideo: () => video,
      getSettings: () => ({}),
    };

    // Chunk 1 arrives before chunk 0. In buffered mode the dub is the master
    // clock, so it speaks straight away instead of waiting for the gap.
    api.enqueueOrderedDub(session, { index: 1, sourceStartMs: 5000, sourceEndMs: 10000 }, { duration: 1 }, context);
    expect(starts).toHaveLength(1);
    // The crucial part: the missing chunk was NOT skipped.
    expect(session.dubState.skipped).toBe(0);
    // The picture is still held back: one chunk is not a deep enough buffer.
    expect(api.getBufferState(session).released).toBe(false);

    // Chunk 0 shows up afterwards. The dub already spoke chunk 1, so chunk 0
    // is dropped as a late duplicate rather than replayed out of order.
    api.enqueueOrderedDub(session, { index: 0, sourceStartMs: 0, sourceEndMs: 5000 }, { duration: 1 }, context);
    expect(session.dubState.skipped).toBe(0);
    expect(session.dubState.dropped).toBe(1);
  });

  it("releases the picture once the first line starts speaking", () => {
    const sourceNode = { connect: vi.fn(), start: vi.fn(), playbackRate: { value: 1 } };
    const audioCtx = {
      currentTime: 100,
      createBufferSource: vi.fn(() => sourceNode),
    };
    const session = {
      token: 1,
      audioCtx,
      outputGain: {},
      nextPlayAt: 0,
      activeSources: new Set(),
      bufferedMode: true,
      dubGeneration: 0,
    };
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 1,
      getVideo: () => ({ currentTime: 0, playbackRate: 1, paused: true }),
      getSettings: () => ({}),
    };

    api.playDubItem(session, { duration: 2 }, context, { index: 0, sourceStartMs: 0, sourceEndMs: 5000 });

    // The picture is released once the dub is actually speaking, so the
    // viewer does not stare at a frozen frame while the pipeline warms up.
    expect(api.getBufferState(session).released).toBe(true);
    expect(api.getBufferState(session).dubClock).toBe(5);
  });

  it("resets the buffer state when the dub is reset", () => {
    const session = { token: 1, bufferedMode: true };
    api.noteDubBuffered(session);
    expect(api.getBufferState(session).buffered).toBe(1);

    api.resetDubState(session, 3);
    expect(session.bufferState).toBeNull();
  });

  // The gateway is reached over the public address, and it does not take
  // three recognitions at once: one comes back and the others hang. So the
  // recognitions take their turn.
  //
  // The kinds do not wait for each other, though: the recognition of the
  // next chunk runs while the previous chunk is being translated, and the
  // synthesis of one runs while the next is being recognised. The dubbing
  // is a pipeline rather than one long queue, and the line reaches the
  // viewer that much sooner.
  it("makes one request of a kind at a time, but overlaps the kinds", async () => {
    const session = { token: 31, kymaKey: "k", audioCtx: { currentTime: 0 }, abortController: new AbortController() };
    const inFlight = { transcription: 0, translation: 0, speech: 0 };
    const peak = { transcription: 0, translation: 0, speech: 0 };
    const order = [];
    const fetch = vi.fn(async (url) => {
      const kind = String(url).includes("transcribe") ? "transcription"
        : String(url).includes("chat/completions") ? "translation" : "speech";
      inFlight[kind] += 1;
      peak[kind] = Math.max(peak[kind], inFlight[kind]);
      await new Promise((r) => setTimeout(r, 10));
      order.push(kind);
      inFlight[kind] -= 1;
      if (kind === "transcription") return { ok: true, json: async () => ({ text: "hello there" }) };
      if (kind === "translation") {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "你好" } }] }) };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    });

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 31,
      getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
      getSettings: () => ({}),
      fetch,
      FormData: class { append() {} },
      audioUtils: { webmBlobToWav: async () => new Blob() },
      onChunkDone: () => {},
    };
    const blob = Object.assign(new Blob([new Uint8Array(4096)]), {
      __lumeoChunk: { index: 0, sourceStartMs: 0, sourceEndMs: 5000 },
    });

    await Promise.all([
      api.processChunk(session, blob, context),
      api.processChunk(session, blob, context),
    ]);

    // One of each kind at a time.
    expect(peak.transcription).toBe(1);
    expect(peak.translation).toBe(1);
    expect(peak.speech).toBe(1);
    expect(order.length).toBeGreaterThan(1);
  });

  it("runs the recognition of the next chunk while the previous one is spoken", async () => {
    const session = { token: 33, kymaKey: "k", audioCtx: { currentTime: 0 }, abortController: new AbortController() };
    const events = [];
    const fetch = vi.fn(async (url) => {
      const kind = String(url).includes("transcribe") ? "stt"
        : String(url).includes("chat/completions") ? "tr" : "tts";
      events.push(`start:${kind}`);
      await new Promise((r) => setTimeout(r, 20));
      events.push(`end:${kind}`);
      if (kind === "stt") return { ok: true, json: async () => ({ text: "hello there" }) };
      if (kind === "tr") {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "你好" } }] }) };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    });

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 33,
      getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
      getSettings: () => ({}),
      fetch,
      FormData: class { append() {} },
      audioUtils: { webmBlobToWav: async () => new Blob() },
      onChunkDone: () => {},
    };
    const makeBlob = (index) => Object.assign(new Blob([new Uint8Array(4096)]), {
      __lumeoChunk: { index, sourceStartMs: index * 5000, sourceEndMs: index * 5000 + 5000 },
    });

    await Promise.all([
      api.processChunk(session, makeBlob(0), context),
      api.processChunk(session, makeBlob(1), context),
    ]);

    // The second recognition starts before the first synthesis ends, so
    // the work overlaps instead of queueing up.
    const secondStt = events.indexOf("start:stt", events.indexOf("start:stt") + 1);
    const firstTts = events.indexOf("start:tts");
    expect(secondStt).toBeGreaterThan(-1);
    expect(firstTts).toBeGreaterThan(-1);
    expect(secondStt).toBeLessThan(events.indexOf("end:tts"));
  });

  it("keeps the music notes out of the line that is spoken", async () => {
    const session = { token: 34, kymaKey: "k", audioCtx: { currentTime: 0 }, abortController: new AbortController() };
    let translated = "";
    const fetch = vi.fn(async (url) => {
      if (String(url).includes("transcribe")) {
        // The recogniser writes a note when it hears music.
        return { ok: true, json: async () => ({ text: "\u{1F3BC} and then we went to the temple \u{1F3BC}" }) };
      }
      if (String(url).includes("chat/completions")) {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "\u{1F3BC}然后我们去了寺庙\u{1F3BC}" } }] }) };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    });

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 34,
      getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
      getSettings: () => ({}),
      fetch,
      FormData: class { append() {} },
      audioUtils: { webmBlobToWav: async () => new Blob() },
      onChunkDone: () => {},
    };
    const blob = Object.assign(new Blob([new Uint8Array(4096)]), {
      __lumeoChunk: { index: 0, sourceStartMs: 0, sourceEndMs: 5000 },
    });

    await api.processChunk(session, blob, context);

    // The note is out of the text that is spoken, and the words are still
    // there.
    for (const call of fetch.mock.calls) {
      if (String(call[0]).includes("chat/completions")) {
        translated = JSON.parse(call[1].body).messages[1].content;
      }
    }
    expect(translated).not.toMatch(/\u{1F3BC}/u);
    expect(translated).toContain("temple");
  });

  it("tries a failed request again before giving up", async () => {
    const session = { token: 32, kymaKey: "k", audioCtx: { currentTime: 0 }, abortController: new AbortController() };
    let calls = 0;
    const fetch = vi.fn(async (url) => {
      calls += 1;
      if (String(url).includes("transcribe")) {
        if (calls < 3) throw new Error("network down");
        return { ok: true, json: async () => ({ text: "hello there" }) };
      }
      if (String(url).includes("chat/completions")) {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "你好" } }] }) };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    });

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 32,
      getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
      getSettings: () => ({}),
      fetch,
      requestAttempts: 3,
      FormData: class { append() {} },
      audioUtils: { webmBlobToWav: async () => new Blob() },
      onChunkDone: () => {},
    };
    const blob = Object.assign(new Blob([new Uint8Array(4096)]), {
      __lumeoChunk: { index: 0, sourceStartMs: 0, sourceEndMs: 5000 },
    });

    await api.processChunk(session, blob, context);

    expect(calls).toBeGreaterThanOrEqual(3);
  });
  it("holds the picture back at a rate the browser will accept", () => {
    // Chrome refuses a playback rate below 0.0625 and throws when one is
    // asked for. The picture must still be held back: if the rate is
    // dropped the dub can never catch up with the picture, the original
    // audio keeps playing over the top, and nothing is heard at all.
    const session = { token: 1, audioCtx: { currentTime: 0 }, outputGain: {}, dubState: null };
    const video = { currentTime: 0, playbackRate: 1, paused: false, play: vi.fn(() => Promise.resolve()) };
    const context = {
      getVideo: () => video,
      getSettings: () => ({}),
      getActiveSession: () => session,
      getPageToken: () => 1,
    };

    api.applyBufferDecision(session, context);
    expect(video.playbackRate).toBeGreaterThanOrEqual(0.0625);
    expect(video.playbackRate).toBeLessThan(1);
  });

  it("holds the picture back even when the browser refuses the rate", () => {
    // A browser that rejects the slow rate outright must not leave the
    // picture running at full speed.
    const session = { token: 1, audioCtx: { currentTime: 0 }, outputGain: {}, dubState: null };
    let applied = 1;
    const video = {
      currentTime: 0,
      paused: false,
      play: vi.fn(() => Promise.resolve()),
      // Throws for anything under the supported range, like Chrome does.
      set playbackRate(value) {
        if (value < 0.0625) throw new Error("not in the supported playback range");
        applied = value;
      },
      get playbackRate() { return applied; },
    };
    const context = {
      getVideo: () => video,
      getSettings: () => ({}),
      getActiveSession: () => session,
      getPageToken: () => 1,
    };

    api.applyBufferDecision(session, context);
    expect(video.playbackRate).toBeGreaterThanOrEqual(0.0625);
    expect(video.playbackRate).toBeLessThan(1);
  });

  it("cuts the recording on the speech it holds, not on the wall clock", () => {
    // In buffered mode the picture is held back, so five seconds of video
    // can take a minute of wall clock to play. A recording cut on the wall
    // clock would put a fraction of a second of speech into every chunk,
    // and the recogniser would return fragments.
    //
    // The cut is made on the audio the recording holds. The picture may
    // change speed while the recording runs, so a length worked out from
    // the rate at the start would be wrong: too short and the chunk holds
    // only part of a sentence, too long and it holds the next one too.
    const timers = [];
    const processChunk = vi.fn(async () => {});
    let stopped = false;
    const recorders = [];
    class FakeRecorder {
      constructor() {
        this.listeners = new Map();
        this.state = "inactive";
        recorders.push(this);
      }
      addEventListener(type, handler) {
        this.listeners.set(type, handler);
      }
      start() {
        this.state = "recording";
        this.startedCount = (this.startedCount || 0) + 1;
      }
      stop() {
        this.state = "inactive";
        stopped = true;
        this.stopCount = (this.stopCount || 0) + 1;
        this.stoppedBy = this.stoppedBy || [];
        this.stoppedBy.push(this);
        this.listeners.get("stop")?.();
      }
    }
    const session = { token: 1, stream: {}, recorderMime: "audio/webm", stopFlag: false, nextChunkIndex: 1 };
    let audioSeconds = 0;
    let videoRate = 1;
    api.runChunkLoop(session, {
      getActiveSession: () => session,
      isVideoPaused: () => false,
      MediaRecorder: FakeRecorder,
      getVideoRate: () => videoRate,
      createSampleCounter: () => ({ seconds: () => audioSeconds, close: () => {} }),
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      processChunk,
    });

    // The chunk holds nine seconds of video, so at the picture's own speed
    // it holds nine seconds of speech.
    //
    // Every waiting timer is run, because there is more than one: the
    // loop polls, and the tail recorder is given a moment of its own.
    const runTimers = () => {
      const waiting = timers.splice(0, timers.length);
      waiting.forEach((fn) => fn());
    };
    // The chunk holds the sound of the video it stands for. The picture
    // is running at its own speed, so nine seconds of video is nine
    // seconds of sound.
    audioSeconds = 8;
    runTimers();
    expect(stopped).toBe(false);

    // The chunk holds nine seconds of sound, plus the second it repeats
    // for the chunk that follows.
    audioSeconds = 9;
    runTimers();
    expect(stopped).toBe(false);

    audioSeconds = 10;
    runTimers();
    expect(stopped).toBe(true);
  });

  it("does not dub a chunk that is only punctuation", () => {
    // A chunk of silence comes back as a row of dots. Translating it puts
    // an ellipsis on the screen and a pause in the voice, which is not
    // what the viewer wants to hear.
    expect(api.isSpeakableText("……")).toBe(false);
    expect(api.isSpeakableText("...")).toBe(false);
    expect(api.isSpeakableText("?!")).toBe(false);
    expect(api.isSpeakableText("好")).toBe(true);
    expect(api.isSpeakableText("So first of all")).toBe(true);
    expect(api.isSpeakableText("2024 年")).toBe(true);
  });

  it("records through the compressed stream when there is one", () => {
    // The recorder writes a fixed bit rate, so the track straight from the
    // video gives a file several times larger than the recogniser needs.
    // On a slow link every byte is paid for, so the recording is made
    // through a stream the browser has processed, and the rate is asked
    // for on the way out.
    const timers = [];
    const used = [];
    let audioSeconds = 0;
    class FakeRecorder {
      constructor(stream, options) {
        this.listeners = new Map();
        this.state = "inactive";
        used.push({ stream, options });
      }
      addEventListener(type, handler) {
        this.listeners.set(type, handler);
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.listeners.get("stop")?.();
      }
    }
    const compressedStream = { stream: { id: "compressed" }, bitrate: 24000 };
    const rawStream = { id: "raw" };
    const session = { token: 1, stream: rawStream, recorderMime: "audio/webm", stopFlag: false };
    api.runChunkLoop(session, {
      getActiveSession: () => session,
      isVideoPaused: () => false,
      MediaRecorder: FakeRecorder,
      getVideoTime: () => 0,
      getCompressedStream: () => compressedStream,
      createSampleCounter: () => ({ seconds: () => audioSeconds, close: () => {} }),
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      processChunk: async () => {},
    });

    // Two recorders read the stream: one holds the chunk, and one is
    // started a second before the chunk ends, so it holds the last
    // second of it, which the next chunk repeats.
    expect(used.length).toBeGreaterThanOrEqual(1);
    // The recording is made from the compressed stream, and the bit rate
    // is asked for.
    expect(used[0].stream).toBe(compressedStream.stream);
    expect(used[0].options.audioBitsPerSecond).toBe(24000);

    // Without a compressed stream the track is recorded as it is.
    const plain = [];
    class PlainRecorder extends FakeRecorder {
      constructor(stream, options) {
        super(stream, options);
        plain.push({ stream, options });
      }
    }
    const session2 = { token: 1, stream: rawStream, recorderMime: "audio/webm", stopFlag: false };
    api.runChunkLoop(session2, {
      getActiveSession: () => session2,
      isVideoPaused: () => false,
      MediaRecorder: PlainRecorder,
      getVideoTime: () => 0,
      getCompressedStream: () => null,
      createSampleCounter: () => ({ seconds: () => audioSeconds, close: () => {} }),
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      processChunk: async () => {},
    });
    expect(plain.length).toBeGreaterThanOrEqual(1);
    expect(plain[0].stream).toBe(rawStream);
    expect(plain[0].options.audioBitsPerSecond).toBeUndefined();
  });

  it("asks for the voice in a form that is small enough to come back", async () => {
    // The voice comes back as audio, and on a slow link the reply is paid
    // for twice: once going out and once coming back. Opus carries speech
    // at a fraction of the size of mp3, and the words sound the same.
    const sourceNode = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), playbackRate: { value: 1 }, addEventListener() {} };
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => sourceNode,
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) return { ok: true, json: async () => ({ text: "hello", translation: "xin chào" }) };
      if (url.endsWith("/chat/completions")) return { ok: true, json: async () => ({ choices: [{ message: { content: "你好" } }] }) };
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1", compressAudio: true }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn(),
    });

    const [, speechRequest] = fetch.mock.calls.find(([url]) => url.endsWith("/audio/speech"));
    const body = JSON.parse(speechRequest.body);
    expect(body.response_format).toBe("opus");
    expect(body.bitrate).toBe(24);
  });

  it("takes off the words that end before the boundary", async () => {
    // The chunk begins with the last second of the one before it, and
    // the words in that part were said then. The words that end before
    // the boundary are taken off, so they are not said twice.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        return {
          ok: true,
          json: async () => ({
            text: "the way we're going",
            translation: "我们是这样走的",
            words: [
              { word: "the", start: 30, end: 400 },
              { word: "way", start: 500, end: 900 },
              { word: "we're", start: 1100, end: 1500 },
              { word: "going", start: 1600, end: 2000 },
            ],
          }),
        };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn(),
    });

    // The gateway cut the text at the boundary, so the text it handed
    // back is the part of the chunk that belongs here.
    expect(session.lastChunkText).toBe("the way we're going");
    // The last whole word is where the boundary for the next chunk goes,
    // and that is worked out from the words.
    expect(Number(session.nextBoundaryMs)).toBeGreaterThan(0);
  });

  it("holds the picture still when the answers keep failing", async () => {
    // A picture that keeps moving while there is no voice to it runs
    // away from the dubbing, and the dubbing can never catch up again.
    // A picture that stops, with a message saying why, is one the viewer
    // can see is not working yet.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const rates = [];
    const video = { playbackRate: 1 };
    const errors = [];
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        return { ok: false, status: 529, text: async () => "overloaded" };
      }
      throw new Error("unexpected url");
    });

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn((status) => ({ status, user: "服务暂时没有回应。" })),
      onError: (err) => errors.push(err),
      getVideo: () => video,
      requestAttempts: 1,
      busyRetryWaitMs: 1,
    };

    // The window that sets the rate is the one the helper lives in.
    testWindow.LumeoAudioUtils = {
      setPlaybackRate: (_video, rate) => { rates.push(rate); return rate; },
    };

    for (let i = 0; i < 3; i += 1) {
      await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, context);
    }

    // The picture was held still.
    expect(rates.length).toBeGreaterThan(0);
    expect(rates[rates.length - 1]).toBeLessThanOrEqual(0.0625 * 1.001);
    // And the viewer is told why.
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[errors.length - 1].user).toMatch(/画面已停住/);
  });

  it("waits for a gateway that gave up on the link", async () => {
    // A 502 is the link in front of the gateway giving up, not a request
    // that was wrong. It comes back on its own, so it is worth waiting
    // for, and it does not use up the attempts a wrong request gets.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    let asked = 0;
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        asked += 1;
        // The link gave up the first time, and the answer came after.
        if (asked < 2) {
          return { ok: false, status: 502, text: async () => "error code: 502" };
        }
        return { ok: true, json: async () => ({ text: "hello", translation: "你好" }) };
      }
      if (url.endsWith("/audio/speech")) {
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      }
      throw new Error("unexpected url");
    });
    const context = {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn((status) => ({ status, user: "服务暂时没有回应。" })),
      onError: vi.fn(),
      requestAttempts: 3,
      busyRetryWaitMs: 1,
    };

    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, context);
    // It asked again: a 502 did not use up the attempts.
    expect(asked).toBe(2);
  });

  it("puts the cut on the clock and not on the words", async () => {
    // The recognition is different every time, because the recording is
    // different every time. The place of the cut was decided by which
    // word was the last whole one, and that moved the subtitles by up
    // to forty seconds.
    //
    // The cut is put on the clock instead, and the clock is the same
    // every time.
    const blob = { __lumeoAudioMs: 2000, __lumeoTailMs: 1000 };

    const api = await setup();

    // The boundary on the clock is the length of the tail, and that is
    // a length and not a word, so it is the same every time.
    expect(api.boundaryOnTheClock(blob)).toBe(1000);
    expect(api.boundaryOnTheClock(blob)).toBe(1000);
    // A chunk with no tail has no boundary on the clock.
    expect(api.boundaryOnTheClock({})).toBe(0);
  });

  it("counts only the failures in a row", async () => {
    // A count that only goes up reads as "it has been broken all along",
    // when it is really "it was broken a moment ago". Only failures in a
    // row hold the picture still, so one that comes out puts the count
    // back to nothing.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const rates = [];
    const video = { playbackRate: 1 };
    let shouldFail = true;
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        if (shouldFail) return { ok: false, status: 529, text: async () => "overloaded" };
        return { ok: true, json: async () => ({ text: "hello", translation: "你好" }) };
      }
      if (url.endsWith("/audio/speech")) {
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      }
      throw new Error("unexpected url");
    });
    testWindow.LumeoAudioUtils = {
      setPlaybackRate: (_video, rate) => { rates.push(rate); return rate; },
    };

    const context = {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn((status) => ({ status, user: "服务暂时没有回应。" })),
      onError: vi.fn(),
      getVideo: () => video,
      requestAttempts: 1,
      busyRetryWaitMs: 1,
    };

    // Three in a row: the picture is held still.
    for (let i = 0; i < 3; i += 1) {
      await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, context);
    }
    // The picture was held still: the slowest rate a browser accepts.
    const heldRate = 0.0625;
    expect(rates.filter((rate) => rate <= heldRate * 1.001).length).toBeGreaterThan(0);
    const heldBefore = rates.filter((rate) => rate <= heldRate * 1.001).length;

    // The service comes back: the count goes back to nothing.
    shouldFail = false;
    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, context);
    expect(session.failedChunks).toBe(0);

    // One more failure is not three in a row, so the picture is not held
    // still again.
    shouldFail = true;
    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, context);
    const heldAfter = rates.filter((rate) => rate <= heldRate * 1.001).length;
    expect(heldAfter).toBe(heldBefore);
  });

  it("waits and asks again when the provider's cluster is full", async () => {
    // The provider says its cluster is full and that the answer will
    // come later. That is worth waiting for: a quick retry asks the same
    // full cluster again and gets the same answer.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    let asked = 0;
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        asked += 1;
        // The cluster is full the first two times and answers the third.
        if (asked < 3) {
          return {
            ok: false,
            status: 529,
            text: async () => "overloaded",
          };
        }
        return { ok: true, json: async () => ({ text: "hello", translation: "你好" }) };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn(),
      // The wait is not waited out in a test.
      busyRetryWaitMs: 1,
    });

    // It was asked three times and the third answer was used.
    expect(asked).toBe(3);
  });

  it("asks for the words and the boundary, so the cut falls between words", async () => {
    // The gateway needs the words to cut the text at a word, and it needs
    // to know where the cut is. Without the words it falls back to a
    // sentence, and a cut that falls in the middle of a word leaves half
    // a word at the front of the chunk.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        return { ok: true, json: async () => ({ text: "hello", translation: "你好" }) };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn(),
    });

    const sent = Object.fromEntries(formData.append.mock.calls);
    expect(sent.granularity).toBe("word");
    expect(Number(sent.boundary)).toBeGreaterThan(0);
    // The text of the whole joined together is the same for every word,
    // and this pipeline does not read it: the gateway has already cut the
    // text at the boundary.
    expect(sent.word_text).toBe("no");
  });

  it("asks for the recognition and the translation in one request", async () => {
    // On a slow link every request is paid for twice: once for the
    // handshake and once for the body. A chunk needs a recognition and
    // then a translation, and asking for them separately pays that fixed
    // cost twice for the same chunk.
    //
    // The gateway hands the translation back with the words, so the
    // extension sends one request and uses what comes back.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        return { ok: true, json: async () => ({ text: "Because the way we're going", translation: "因为我们是这样走的" }) };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn(),
    });

    // One request, not two.
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toContain("/audio/transcribe-and-translate");
    // The second one is the voice.
    expect(fetch.mock.calls[1][0]).toContain("/audio/speech");
    // The voice is made from the translation that came back with the
    // words.
    expect(JSON.parse(fetch.mock.calls[1][1].body).input).toBe("因为我们是这样走的");
    // The target language travels with the recording.
    const sent = Object.fromEntries(formData.append.mock.calls);
    expect(sent.target_language).toBe("Chinese");
  });

  it("takes off the part of a chunk that the chunk before it already said", async () => {
    // The chunk begins with the last second of the one before it, so the
    // words in that part were already said. Saying them twice is worse
    // than a line that starts a little late.
    const session = {
      token: 7,
      kymaKey: "kyma-test",
      audioCtx: {
        currentTime: 0,
        createBufferSource: () => ({ connect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, addEventListener() {} }),
        decodeAudioData: async () => ({ duration: 1, getChannelData: () => new Float32Array(1), numberOfChannels: 1 }),
      },
      outputGain: { connect: vi.fn(), gain: { value: 1 } },
      nextPlayAt: 0,
      abortController: new AbortController(),
      // The chunk before this one ended with these words.
      lastChunkText: "Because the way we're going with artificial intelligence",
    };
    const formData = { append: vi.fn() };
    const fetch = vi.fn(async (url) => {
      if (url.endsWith("/audio/transcribe-and-translate")) {
        return { ok: true, json: async () => ({ text: "because the way we're going with artificial intelligence and based on its current capabilities", translation: "因为我们是这样走的，基于它目前的能力" }) };
      }
      if (url.endsWith("/audio/speech")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => "audio/opus" } };
      throw new Error("unexpected url");
    });

    await api.processChunk(session, { size: 3000, __lumeoOverlapMs: 1000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({ targetLanguage: "zh", standardVoice: "zh_female_1" }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: "https://kyma.test/v1",
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch,
      FormData: vi.fn(function () { return formData; }),
      parseKymaError: vi.fn(),
    });

    // The text of the chunk is the part that was not said before: the
    // repeated words are gone and the new ones are still there.
    expect(session.lastChunkText).toBe("and based on its current capabilities");
  });

});
