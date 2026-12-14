import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function setup() {
  const { window } = await createSandboxWindow();
  window.LumeoAudioUtils = {
    findVideo: () => {
      const v = window.document.createElement("video");
      v.volume = 1;
      v.muted = false;
      return v;
    },
  };
  window.LumeoCaptionOrchestrator = {
    start: vi.fn(async (ctx) => {
      ctx.onSessionCreated({ type: "caption", cues: [] });
      return { ok: true };
    }),
  };

  loadService("services/session-manager.js", window);
  const manager = window.LumeoSessionManager;

  const callbacks = {
    removeOverlay: vi.fn(),
    buildOverlay: vi.fn(),
    setStatusText: vi.fn(),
    setOverlayState: vi.fn(),
    applyTierToolbar: vi.fn(),
    applySourceVisibility: vi.fn(),
    emitState: vi.fn(),
    emitEnded: vi.fn(),
  };

  manager.init(callbacks);
  manager.setSettings({ targetLanguage: "vi", tier: "caption" });
  return { window, manager, callbacks };
}

describe("services/session-manager.js", () => {
  let window;
  let manager;
  let callbacks;

  beforeEach(async () => {
    ({ window, manager, callbacks } = await setup());
  });

  it("handles startSession with a string tier without mangling settings", async () => {
    const res = await manager.startSession("caption");
    expect(res.ok).toBe(true);
    expect(manager.getSession()).toBeTruthy();
    expect(manager.getSettings().tier).toBe("caption");
    expect(manager.getSettings().targetLanguage).toBe("vi");
  });

  it("starts the picture at the rate the buffer is built at", async () => {
    // A picture at the slowest rate a browser accepts looks broken to a
    // viewer, and the buffer is built in a second or two anyway. The
    // controller takes the picture over as soon as it is running, and it
    // keeps the picture at this rate until the dub is ahead of it.
    const rates = [];
    window.LumeoAudioUtils.setPlaybackRate = (_video, rate) => {
      rates.push(rate);
      return rate;
    };
    window.LumeoAudioUtils.captureWithRetry = vi.fn(async () => ({
      getTracks: () => [{ kind: "audio", stop() {} }],
    }));
    window.AudioContext = class {
      constructor() {
        this.currentTime = 0;
        this.state = "running";
        this.destination = {};
      }
      createGain() { return { gain: { value: 1 }, connect() {} }; }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() { return { fftSize: 2048, connect() {}, disconnect() {} }; }
      close() { return Promise.resolve(); }
    };
    window.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
      headers: { get: () => "" },
    }));
    window.LumeoStandardPipeline = {
      pickRecorderMime: () => "audio/webm",
      DEFAULT_CHUNK_MS: 9000,
      scheduleBufferTick: vi.fn(),
      processChunk: vi.fn(),
      buildSession: vi.fn(),
      runChunkLoop: vi.fn(async () => {}),
    };
    manager.setSettings({
      tier: "standard",
      targetLanguage: "vi",
      gatewayBaseUrl: "https://gateway.test/v1",
      gatewayToken: "token",
      bufferedMode: true,
    });

    const res = await manager.startSession("standard");
    if (!res.ok) console.log("启动失败:", res.error, "| 缺:", JSON.stringify(res.missingProviders));
    expect(res.ok).toBe(true);
    expect(rates.length).toBeGreaterThan(0);
    // The slowest rate a browser accepts is a sixteenth.
    expect(rates[0]).toBeGreaterThan(0.0625);
    expect(rates[0]).toBeCloseTo(0.8, 5);
  });

  it("prevents starting a duplicate session when already running", async () => {
    await manager.startSession("caption");
    const duplicate = await manager.startSession("caption");
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error).toBe("会话已在运行中。");
  });

  it("gracefully stops with restart reason without removing overlay", async () => {
    await manager.startSession("caption");
    expect(manager.getSession()).toBeTruthy();

    manager.stopSession("restart");
    expect(manager.getSession()).toBeNull();
    expect(callbacks.removeOverlay).not.toHaveBeenCalled();
  });

  it("invokes removeOverlay on standard stop", async () => {
    await manager.startSession("caption");
    manager.stopSession("user-stop");
    expect(manager.getSession()).toBeNull();
    expect(callbacks.removeOverlay).toHaveBeenCalled();
  });

  it("restarts session with new settings via restartSession", async () => {
    await manager.startSession({ tier: "caption", targetLanguage: "vi" });
    expect(manager.getSettings().targetLanguage).toBe("vi");

    const restartRes = await manager.restartSession({ targetLanguage: "ja" });
    expect(restartRes.ok).toBe(true);
    expect(manager.getSession()).toBeTruthy();
    expect(manager.getSettings().targetLanguage).toBe("ja");
  });

  it("aborts active starting pipeline when stopSession is called while starting", async () => {
    let capturedCtx = null;
    const fakePipeline = { stop: vi.fn() };
    window.LumeoCaptionOrchestrator.start = vi.fn(async (ctx) => {
      capturedCtx = ctx;
      ctx.setActivePipeline(fakePipeline);
      // Simulate delay while translating
      await new Promise((r) => setTimeout(r, 200));
      return { ok: true };
    });

    // Start session without awaiting completion
    const startPromise = manager.startSession({ tier: "caption", targetLanguage: "vi" });
    expect(manager.isStarting()).toBe(true);

    // Stop while starting
    manager.stopSession("user-stop");

    expect(fakePipeline.stop).toHaveBeenCalled();
    expect(manager.isStarting()).toBe(false);
    await startPromise;
  });

  it("automatically restarts caption session when targetLanguage changes live", async () => {
    await manager.startSession({ tier: "caption", targetLanguage: "vi" });
    expect(manager.getSettings().targetLanguage).toBe("vi");

    manager.applySettingsLive({ targetLanguage: "ja" });
    // Let async restart run
    await new Promise((r) => setTimeout(r, 10));

    expect(manager.getSettings().targetLanguage).toBe("ja");
  });

  it.each(["configured", "on-demand"])("keeps the chooser after a failed Standard switch with a %s key, and clears it on success", async (source) => {
    const capture = Promise.withResolvers();
    const fallback = { type: "caption", choiceOnly: true, pipeline: { stop: vi.fn() } };
    let ctx;
    window.LumeoCaptionOrchestrator.start.mockImplementation(async (context) => {
      ctx = context;
      ctx.onSessionCreated(fallback);
      return { ok: true };
    });
    callbacks.setCaptionFallbackChoice = vi.fn();
    callbacks.showToast = vi.fn();
    window.LumeoAudioUtils.captureWithRetry = vi.fn().mockReturnValueOnce(capture.promise)
      .mockResolvedValue({ getTracks: () => [] });
    window.LumeoStandardPipeline = {
      pickRecorderMime: () => "audio/webm",
      runChunkLoop: vi.fn(),
    };
    window.AudioContext = class {
      createGain() { return { gain: {}, connect() {} }; }
      close() { return Promise.resolve(); }
    };
    window.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
      headers: { get: () => "" },
    }));
    const requestKey = vi.fn().mockResolvedValue("test-key");
    await manager.startSession({ tier: "caption", kymaKey: source === "configured" ? "test-key" : "" });
    try {
      expect(requestKey).not.toHaveBeenCalled();
      const token = ctx.getPageToken();
      const switching = ctx.onSwitchToStandard(requestKey);
      expect(manager.getSession()).toBe(fallback);
      expect(callbacks.setCaptionFallbackChoice).not.toHaveBeenCalled();
      capture.reject(new Error("Capture denied"));
      await switching;

      expect(manager.getSession()).toBe(fallback);
      expect(ctx.getPageToken()).toBe(token);
      expect(manager.getSettings().tier).toBe("caption");
      expect(fallback.pipeline.stop).not.toHaveBeenCalled();
      expect(callbacks.setCaptionFallbackChoice).not.toHaveBeenCalled();
      expect(callbacks.removeOverlay).not.toHaveBeenCalled();
      expect(callbacks.setStatusText).toHaveBeenLastCalledWith("选择兜底方案");
      expect(callbacks.showToast).toHaveBeenCalledWith("Capture denied", 7000);

      await ctx.onSwitchToStandard(requestKey);
      expect(manager.getSession()).toMatchObject({ type: "standard", kymaKey: "test-key" });
      expect(manager.getSettings().tier).toBe("standard");
      expect(fallback.pipeline.stop).toHaveBeenCalledOnce();
      expect(callbacks.setCaptionFallbackChoice).toHaveBeenCalledExactlyOnceWith(null);
      expect(requestKey).toHaveBeenCalledTimes(source === "on-demand" ? 2 : 0);
    } finally {
      manager.stopSession();
    }
  });

  it.each(["standard", "realtime"])("discards %s audio that arrives after Stop", async (tier) => {
    const capture = Promise.withResolvers();
    const track = { stop: vi.fn() };
    window.LumeoAudioUtils.captureWithRetry = vi.fn(() => capture.promise);
    window.LumeoStandardPipeline = { pickRecorderMime: vi.fn() };
    window.LumeoRealtimePipeline = { buildSession: vi.fn() };

    const starting = manager.startSession({ tier, kymaKey: "test-key" });
    expect(manager.isStarting()).toBe(true);
    manager.stopSession("yt-navigation");
    capture.resolve({ getTracks: () => [track] });

    await expect(starting).resolves.toMatchObject({ ok: false, error: "启动已取消。" });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(window.LumeoStandardPipeline.pickRecorderMime).not.toHaveBeenCalled();
    expect(window.LumeoRealtimePipeline.buildSession).not.toHaveBeenCalled();
    expect(manager.getSession()).toBeNull();
  });
});

async function setupRealtime() {
  const { window } = await createSandboxWindow();
  const video = window.document.createElement("video");
  video.volume = 1;
  video.muted = false;
  const track = { stop: vi.fn(), kind: "audio" };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };

  window.LumeoAudioUtils = {
    findVideo: () => video,
    captureWithRetry: vi.fn(async () => stream),
  };
  window.LumeoKyma = {
    endSession: vi.fn(),
    heartbeat: vi.fn(),
  };
  window.LumeoRealtimePipeline = {
    buildSession: vi.fn(async (opts) => ({
      type: "realtime",
      token: opts.token,
      stream: opts.audioStream,
      targetLanguage: opts.targetLanguage,
      realtimeVoice: opts.realtimeVoice,
      pc: { close: vi.fn() },
      dc: { close: vi.fn() },
      kymaSessionId: `kyma-${opts.token}`,
      kymaKey: opts.kymaKey,
    })),
    handleEvent: vi.fn(),
  };

  loadService("services/session-manager.js", window);
  const manager = window.LumeoSessionManager;
  const callbacks = {
    removeOverlay: vi.fn(),
    buildOverlay: vi.fn(),
    setStatusText: vi.fn(),
    setOverlayState: vi.fn(),
    applyTierToolbar: vi.fn(),
    applySourceVisibility: vi.fn(),
    emitState: vi.fn(),
    emitEnded: vi.fn(),
    showToast: vi.fn(),
    notifyBackground: vi.fn(),
    onHandoverSettingsApplied: vi.fn(),
    startCaptionPoll: vi.fn(),
    stopCaptionPoll: vi.fn(),
  };

  manager.init(callbacks);
  manager.setSettings({
    tier: "realtime",
    targetLanguage: "vi",
    realtimeVoice: "voice-a",
    kymaKey: "test-key",
  });
  return { window, manager, callbacks, stream, track };
}

describe("services/session-manager.js realtime handover", () => {
  it("keeps the shared MediaStream alive after switching language", async () => {
    const { manager, stream, track } = await setupRealtime();
    const started = await manager.startSession();
    expect(started.ok).toBe(true);

    const first = manager.getSession();
    expect(first).toBeTruthy();

    manager.applySettingsLive({ targetLanguage: "ja" });
    await new Promise((r) => setTimeout(r, 20));

    const second = manager.getSession();
    expect(second).not.toBe(first);
    expect(second.stream).toBe(stream);

    // The old session is disposed after the overlap window, but it must not
    // stop the stream tracks that the new session is using.
    await new Promise((r) => setTimeout(r, 450));
    expect(first.pc.close).toHaveBeenCalled();
    expect(track.stop).not.toHaveBeenCalled();

    manager.stopSession();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("rolls back settings and the page token when handover fails", async () => {
    const { window, manager, callbacks } = await setupRealtime();
    await manager.startSession();
    const first = manager.getSession();
    const tokenBefore = manager.getPageToken();

    window.LumeoRealtimePipeline.buildSession.mockRejectedValueOnce(new Error("mint failed"));
    manager.applySettingsLive({ targetLanguage: "ja" });
    await new Promise((r) => setTimeout(r, 20));

    expect(manager.getSession()).toBe(first);
    expect(manager.getSettings().targetLanguage).toBe("vi");
    expect(manager.getPageToken()).toBe(tokenBefore);
    expect(callbacks.showToast).toHaveBeenCalled();
  });
});

describe("language names", () => {
  it("resolves a region variant to the readable language name", async () => {
    // The settings page offers "zh-CN" and "zh-TW", while the language table
    // is keyed by plain codes. Without the fallback the model would be asked
    // to "translate into zh-CN" instead of the name it expects.
    const { window } = await createSandboxWindow();
    window.LumeoAudioUtils = { findVideo: () => null };
    loadService("services/session-manager.js", window);
    const { langNameFor } = window.LumeoSessionManager;

    expect(langNameFor("zh")).toBe("中文 (中文)");
    expect(langNameFor("zh-CN")).toBe("中文 (中文)");
    expect(langNameFor("zh-TW")).toBe("中文 (中文)");
    expect(langNameFor("en")).toBe("英语 (English)");
    expect(langNameFor("en-US")).toBe("英语 (English)");
    // An unknown code is still better than nothing in the prompt.
    expect(langNameFor("xx")).toBe("xx");
    expect(langNameFor("")).toBe("");
  });

  it("answers for a region variant through the map as well", async () => {
    // The standard pipeline reads the table by key, so the map itself has to
    // resolve "zh-CN" and not only the helper function.
    const { window } = await createSandboxWindow();
    window.LumeoAudioUtils = { findVideo: () => null };
    loadService("services/session-manager.js", window);
    const { __langNameLookup } = window.LumeoSessionManager;

    expect(__langNameLookup["zh-CN"]).toBe("中文 (中文)");
    expect(__langNameLookup["en-US"]).toBe("英语 (English)");
    expect(__langNameLookup["ja"]).toBe("日语 (日本語)");
  });

  it("names every language the settings page offers", async () => {
    // The page used to offer more languages than the table named, so those
    // reached the model as bare codes.
    const { window } = await createSandboxWindow();
    window.LumeoAudioUtils = { findVideo: () => null };
    loadService("services/session-manager.js", window);
    const { langNameFor } = window.LumeoSessionManager;

    const html = readFileSync(
      path.join(REPO_ROOT, "options.html"),
      "utf8",
    );
    const start = html.indexOf('id="targetLanguage"');
    const end = html.indexOf("</select>", start);
    const codes = [...html.slice(start, end).matchAll(/<option value="([^"]+)"/g)]
      .map((m) => m[1]);

    expect(codes.length).toBeGreaterThan(20);
    const bare = codes.filter((code) => langNameFor(code) === code);
    expect(bare).toEqual([]);
  });
});


