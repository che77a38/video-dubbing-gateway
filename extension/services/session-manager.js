(() => {
  "use strict";

  if (window.LumeoSessionManager?.__loaded) return;

  const SESSION_LIMIT_MS = 60 * 60 * 1000;
  const SESSION_WARNING_MS = 55 * 60 * 1000;
  const HEARTBEAT_MS = 30_000;
  const VOICE_GAIN_MAX = 2.0;

  // The language table lives in lib/languages.js so that the settings page,
  // the overlay and the dubbing pipeline cannot drift apart. The display
  // name is what ends up in the instruction to the translation model, and a
  // region variant such as "zh-CN" has to be resolved to "中文 (中文)".
  const LANGUAGES = window.LumeoLanguages?.LANGUAGES || [];
  const langNameFor = (code) => window.LumeoLanguages?.nameFor?.(code) || "";
  const LANG_NAME_LOOKUP = window.LumeoLanguages?.byCode || {};

  const STANDARD_DEFAULT_VOICE = window.LumeoVoicePicker?.STANDARD_DEFAULT_VOICE || "English_magnetic_voiced_man";

  let session = null;
  let prevSession = null;
  let startAttempt = null;
  let activeStartingPipeline = null;
  let pageToken = 0;
  // The caption pipeline fills this object in as it learns why the
  // subtitles could not be read. The orchestrator writes into it too, so
  // both the "no track" probe and the choice panel see the same facts.
  // It is reset for every session: what was true of the last video says
  // nothing about this one, and a stale reason would put the wrong
  // message on the next page.
  let captionDiagnostics = {};
  let settings = null;
  let videoEl = null;
  let initialVideoVolume = 1.0;
  let initialVideoMuted = false;
  let onYTPause = null;
  let onYTPlay = null;
  let onYTSeeked = null;

  let heartbeatTimer = null;
  let warningTimer = null;
  let limitTimer = null;
  let warningShown = false;

  let callbacks = {};

  function init(cb) {
    callbacks = cb;
  }

  function getSession() { return session; }
  function getPrevSession() { return prevSession; }
  function getPageToken() { return pageToken; }
  function getSettings() { return settings; }
  function setSettings(s) { settings = s; }
  function getVideoEl() { return videoEl; }
  function setVideoEl(v) { videoEl = v; }
  function incrementPageToken() { return ++pageToken; }

  function startHeartbeat(kymaSessionId, kymaKey) {
    stopHeartbeat();
    if (!kymaSessionId || !kymaKey) return;
    heartbeatTimer = setInterval(() => {
      if (!session) return;
      void window.LumeoKyma?.heartbeat(kymaSessionId, kymaKey);
    }, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function startSessionTimer() {
    clearSessionTimer();
    warningShown = false;
    warningTimer = setTimeout(() => {
      if (warningShown) return;
      warningShown = true;
      callbacks.showToast?.("会话将在 5 分钟后结束", 6000);
    }, SESSION_WARNING_MS);
    limitTimer = setTimeout(() => {
      stopSession("auto-stop-60min");
      callbacks.emitEnded?.("已在 60 分钟时自动停止 —— 重新开始即可继续。");
    }, SESSION_LIMIT_MS);
  }

  function clearSessionTimer() {
    if (warningTimer) { clearTimeout(warningTimer); warningTimer = null; }
    if (limitTimer) { clearTimeout(limitTimer); limitTimer = null; }
  }

  async function buildRealtimeSession(token, audioStream, opts) {
    return window.LumeoRealtimePipeline.buildSession({
      token: token,
      audioStream: audioStream,
      kymaKey: opts.kymaKey,
      targetLanguage: opts.targetLanguage || "en",
      realtimeVoice: opts.realtimeVoice || "",
      kyma: window.LumeoKyma,
      isFresh: () => token === pageToken,
      onStatus: (txt) => callbacks.setStatusText?.(txt),
      onOverlayState: (st) => callbacks.setOverlayState?.(st),
      onRealtimeEvent: (raw, tok) => handleRealtimeEvent(raw, tok),
      onConnectionLost: (newSession) => {
        if (newSession === session) {
          stopSession("connection-lost");
          callbacks.emitEnded?.("连接已断开。");
        }
      },
      computeGain,
      getVoiceVolume: () => settings?.voiceVolume ?? 100,
    });
  }

  function handleRealtimeEvent(raw, token) {
    window.LumeoRealtimePipeline?.handleEvent(raw, {
      isFresh: () => !(token !== pageToken && session?.token !== token),
      currentTargetText: callbacks.getCurrentTexts?.().target || "",
      appendTargetDelta: (delta) => {
        const texts = callbacks.getCurrentTexts?.() || { source: "", target: "" };
        const updated = texts.target + delta;
        callbacks.setCurrentTexts?.(texts.source, updated);
        return updated;
      },
      setTargetText: (txt) => callbacks.setTargetText?.(txt),
      setOverlayState: (st) => callbacks.setOverlayState?.(st),
      setStatusText: (txt) => callbacks.setStatusText?.(txt),
      pushHistoryTurn: (finalText) => {
        const texts = callbacks.getCurrentTexts?.() || { source: "", target: "" };
        callbacks.setCurrentTexts?.(texts.source, finalText || texts.target);
      },
    });
  }

  function computeGain(voiceVolume) {
    return voiceVolume === 0 ? 0 : (voiceVolume / 100) * VOICE_GAIN_MAX;
  }

  function applyVolumes(originalVolume, voiceVolume) {
    if (!videoEl || !videoEl.isConnected) {
      videoEl = window.LumeoAudioUtils?.findVideo?.() || (typeof document !== "undefined" ? document.querySelector("video") : null);
    }
    if (videoEl) {
      const isMuted = !!settings?.muteOriginal || (originalVolume ?? 0) === 0;
      videoEl.volume = Math.max(0, Math.min(1, (originalVolume ?? 18) / 100));
      videoEl.muted = isMuted;
    }
    if (session?.outputGain) {
      session.outputGain.gain.value = computeGain(voiceVolume ?? 100);
    } else if (session?.remoteAudio) {
      session.remoteAudio.volume = Math.min((voiceVolume ?? 100) / 100, 1.0);
      session.remoteAudio.muted = voiceVolume === 0;
    }
  }

  async function requestHandover(partial, previousSettings = null) {
    if (!session) return;
    const oldSession = session;
    const oldSettings = previousSettings || settings;
    const newSettings = { ...oldSettings, ...partial };
    const same =
      newSettings.targetLanguage === oldSession.targetLanguage &&
      (newSettings.realtimeVoice || "") === (oldSession.realtimeVoice || "");
    if (same) return;

    callbacks.setOverlayState?.("connecting");

    const previousToken = pageToken;
    const newToken = ++pageToken;
    settings = newSettings;
    callbacks.notifyBackground?.({ type: "UPDATE_SETTINGS", settings: newSettings });
    callbacks.onHandoverSettingsApplied?.(newSettings);

    let newSession;
    try {
      newSession = await buildRealtimeSession(newToken, oldSession.stream, {
        kymaKey: newSettings.kymaKey,
        targetLanguage: newSettings.targetLanguage,
        realtimeVoice: newSettings.realtimeVoice,
      });
      if (newToken !== pageToken) {
        // A newer handover (or stop) won the race. Discard this candidate
        // without touching the stream still used by the live session.
        disposeSession(newSession, { stopTracks: false });
        return;
      }
    } catch (err) {
      if (newToken !== pageToken) return;
      // The old session is still live; restore its token and settings so its
      // event stream and the UI stay coherent.
      pageToken = previousToken;
      settings = oldSettings;
      callbacks.notifyBackground?.({ type: "UPDATE_SETTINGS", settings: oldSettings });
      callbacks.onHandoverSettingsApplied?.(oldSettings);
      callbacks.setStatusText?.("切换失败 —— 保持当前会话");
      callbacks.setOverlayState?.("live");
      callbacks.showToast?.(err.message, { cta: err.cta, ctaLabel: err.ctaLabel }, 9000);
      return;
    }

    prevSession = oldSession;
    session = newSession;
    callbacks.setStatusText?.("翻译中");
    callbacks.setOverlayState?.("live");

    setTimeout(() => {
      // The new session reuses the same MediaStream tracks. Stopping them here
      // would silently kill audio for the session that just went live.
      disposeSession(oldSession, { stopTracks: false });
      if (prevSession === oldSession) prevSession = null;
    }, 400);

    startHeartbeat(newSession.kymaSessionId, newSession.kymaKey);
    applyVolumes(settings.originalVolume, settings.voiceVolume);
  }

  // Which credential the Standard tier needs depends on the selected
  // provider: the self-hosted gateway only needs a base URL, while the Kyma
  // route needs an API key.
  function missingDubCredentialMessage() {
    const gatewayBase = String(settings?.gatewayBaseUrl || "").trim();
    if (gatewayBase) {
      return `网关 ${gatewayBase} 没有响应。请确认容器正在运行，然后重新开始。`;
    }
    return "请在标准配音中填入Kyma的密钥，然后重新开始。";
  }

  async function startStandardSession(fallbackSession = null, kymaKey = settings.kymaKey) {
    const gatewayBase = String(settings?.gatewayBaseUrl || "").trim();
    const gatewayToken = String(settings?.gatewayToken || "").trim();
    // The self-hosted gateway needs no key unless it enforces one.
    const usingGateway = !!gatewayBase;
    if (!kymaKey && !usingGateway) {
      return {
        ok: false,
        error: missingDubCredentialMessage(),
        errorCode: "missing-dub-key",
        missingProviders: ["kyma"],
        slotsMissingKeys: ["dubPipeline"],
      };
    }
    const audioUtils = window.LumeoAudioUtils;
    const video = audioUtils?.findVideo();
    if (!video) return { ok: false, error: "这个页面上没有视频元素。" };
    videoEl = video;

    const token = fallbackSession ? pageToken : ++pageToken;
    const cancelled = () => token !== pageToken || (fallbackSession && session !== fallbackSession);
    let stream;
    try {
      callbacks.buildOverlay?.();
      callbacks.setStatusText?.("正在获取音频");
      stream = await audioUtils.captureWithRetry(video);
    } catch (err) {
      if (cancelled()) return { ok: false, error: "启动已取消。" };
      if (!fallbackSession) callbacks.removeOverlay?.();
      return { ok: false, error: err.message || "无法捕获视频音频。请先点击视频的播放按钮，然后重试。" };
    }
    if (cancelled()) {
      disposeSession({ stream });
      return { ok: false, error: "启动已取消。" };
    }

    const recorderMime = window.LumeoStandardPipeline.pickRecorderMime(audioUtils);
    if (!recorderMime) {
      stream.getTracks().forEach((t) => t.stop());
      if (!fallbackSession) callbacks.removeOverlay?.();
      return { ok: false, error: "当前浏览器无法为标准配音录制视频音频。请改用 Chrome/Edge 后重试。" };
    }

    let audioCtx;
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      if (!fallbackSession) callbacks.removeOverlay?.();
      return { ok: false, error: "AudioContext 不可用：" + err.message };
    }
    const outputGain = audioCtx.createGain();
    outputGain.gain.value = computeGain(settings.voiceVolume ?? 100);
    outputGain.connect(audioCtx.destination);

    if (fallbackSession) {
      disposeSession(fallbackSession);
      settings = { ...settings, tier: "standard", kymaKey };
    }
    const newSession = {
      token: fallbackSession ? ++pageToken : token,
      type: "standard",
      stream,
      audioCtx,
      outputGain,
      remoteAudio: null,
      pc: null,
      dc: null,
      kymaSessionId: null,
      // The gateway token rides on the same field: the Standard pipeline only
      // ever uses it as a Bearer credential for the configured base URL.
      kymaKey: kymaKey || gatewayToken,
      recorderMime,
      activeRecorder: null,
      nextPlayAt: 0,
      contextLines: [],
      nextChunkIndex: 0,
      dubStartIndex: 0,
      dubGeneration: 0,
      chunkGeneration: 0,
      stopFlag: false,
      abortController: new AbortController(),
      // Buffered mode: the picture is held back while the dub catches up.
      // The slot timeline is stamped from the wall clock, so it keeps running
      // even while the picture is paused.
      bufferedMode: settings.bufferedPlayback !== false,
      bufferState: null,
      slotOriginMs: null,
      slotOriginWallMs: null,
      // The recording is written through an audio context of its own, so
      // the file can be small enough for a slow link to carry. The browser
      // may refuse, and the recording then uses the track as it is.
      compressedStream: null,
    };
    session = newSession;
    // The compressed stream is made once, here, so the recording loop
    // stays synchronous.
    try {
      const compressed = await window.LumeoAudioUtils?.createCompressedStream?.(stream, {
        sampleRate: 16000,
        bitrate: 24000,
      });
      if (compressed?.stream) newSession.compressedStream = compressed;
    } catch {}
    callbacks.applyTierToolbar?.();

    callbacks.setStatusText?.("翻译中");
    callbacks.setOverlayState?.("live");
    startSessionTimer();
    applyVolumes(settings.originalVolume, settings.voiceVolume);
    callbacks.applySourceVisibility?.();
    if (settings.showSource) callbacks.startCaptionPoll?.();

    onYTPause = () => {
      if (session?.audioCtx && session.audioCtx.state === "running") {
        session.audioCtx.suspend().catch(() => {});
      }
      callbacks.setStatusText?.("已暂停");
      callbacks.setOverlayState?.("paused");
      callbacks.emitState?.({ paused: true, status: "已暂停" });
    };
    onYTPlay = () => {
      if (session?.audioCtx && session.audioCtx.state === "suspended") {
        session.audioCtx.resume().catch(() => {});
      }
      callbacks.setStatusText?.("翻译中");
      callbacks.setOverlayState?.("live");
      callbacks.emitState?.({ paused: false, status: "翻译中" });
    };
    onYTSeeked = () => {
      if (session?.activeSources) {
        for (const src of session.activeSources) {
          try { src.stop(); } catch {}
        }
        session.activeSources.clear();
      }
      if (session) {
        session.nextPlayAt = 0;
        session.duckUntil = 0;
        session.dubGeneration = (Number(session.dubGeneration) || 0) + 1;
        session.chunkGeneration = (Number(session.chunkGeneration) || 0) + 1;
        session.dubStartIndex = Number(session.nextChunkIndex) || 0;
        // The recording timeline restarts from the new picture position.
        session.slotOriginMs = null;
        session.slotOriginWallMs = null;
        window.LumeoStandardPipeline?.resetDubState?.(session, session.dubStartIndex);
        // The picture is held back again until the dub has caught up with the
        // new position.
        if (session.bufferedMode && video) {
          try {
            video.playbackRate = 1;
            video.pause();
          } catch {}
          window.LumeoStandardPipeline?.scheduleBufferTick?.(session, standardPipelineContext());
        }
        // Drop the in-flight chunk: it may straddle the seek boundary.
        try {
          if (session.activeRecorder && session.activeRecorder.state !== "inactive") {
            session.activeRecorder.stop();
          }
        } catch {}
      }
      if (video) {
        if (settings?.muteOriginal) {
          video.muted = true;
          video.volume = 0;
        } else {
          video.volume = (settings?.originalVolume ?? 18) / 100;
        }
      }
    };
    video.addEventListener("pause", onYTPause);
    video.addEventListener("play", onYTPlay);
    video.addEventListener("seeked", onYTSeeked);

    window.LumeoStandardPipeline.runChunkLoop(newSession, {
      getActiveSession: () => session,
      isVideoPaused: () => !!videoEl?.paused,
      getVideoTime: () => videoEl?.currentTime || 0,
      // The picture may be held back, so the recording has to be stretched
      // to cover the whole span of video a chunk stands for.
      getVideoRate: () => videoEl?.playbackRate || 1,
      // Counts the audio going into the recording, so a chunk is cut on the
      // speech it holds rather than on the wall clock.
      createSampleCounter: (stream, ctx) => window.LumeoAudioUtils?.createSampleCounter?.(stream, ctx) || null,
      // The recording is written at a rate the recogniser can use, which
      // makes the file several times smaller. On a slow link that is the
      // difference between keeping up and falling behind.
      getCompressedStream: () => newSession.compressedStream || null,
      processChunk: (sessionRef, blob) => window.LumeoStandardPipeline.processChunk(sessionRef, blob, standardPipelineContext()),
      chunkMs: window.LumeoStandardPipeline.DEFAULT_CHUNK_MS || 5000,
    });

    // In buffered mode the picture waits for the first dubbed lines, so the
    // viewer sees the video start only once the dub is already under way.
    if (newSession.bufferedMode && videoEl) {
      // The picture is held back by crawling, not by being paused. A
      // paused video hands the recorder silence, and the dub could then
      // never get ahead of the picture to release it.
      //
      // The rate it starts at is the rate the buffer is built at, not the
      // slowest a browser accepts. A picture at that slowest rate looks
      // broken to a viewer, and the buffer is built in a second or two
      // anyway.
      try {
        window.LumeoAudioUtils?.setPlaybackRate?.(videoEl, 0.8);
        if (videoEl.paused) videoEl.play().catch(() => {});
      } catch {}
      // The controller owns the picture from here on: it releases it once the
      // dub is ahead, and keeps it from outrunning the dub afterwards.
      window.LumeoStandardPipeline?.scheduleBufferTick?.(newSession, standardPipelineContext());
    }
    callbacks.emitState?.({
      running: true,
      paused: false,
      status: "翻译中",
      ...(fallbackSession && { errorMessage: "", errorCode: "", missingProviders: [], slotsMissingKeys: [] }),
    });
    return { ok: true };
  }

  function standardPipelineContext() {
    const gatewayBase = String(settings?.gatewayBaseUrl || "").trim();
    return {
      getActiveSession: () => session,
      getPageToken: () => pageToken,
      getSettings: () => settings || {},
      langNameByCode: LANG_NAME_LOOKUP,
      standardDefaultVoice: STANDARD_DEFAULT_VOICE,
      // The self-hosted gateway wins when configured; otherwise fall back to Kyma.
      kymaBase: gatewayBase || window.LumeoKyma?.KYMA_BASE,
      // The gateway cannot be reached from a content script directly: it
      // answers with no CORS headers, and the browser blocks a page from
      // reading such a response. The requests go through the background
      // instead, which holds the host permissions.
      fetch: gatewayBase
        ? (window.LumeoGatewayClient?.fetch || fetch)
        : fetch,
      translateModel: settings?.gatewayTranslateModel || undefined,
      speechModel: settings?.gatewaySpeechModel || undefined,
      sttModel: settings?.gatewaySttModel || undefined,
      parseKymaError: window.LumeoKyma?.parseError,
      audioUtils: window.LumeoAudioUtils,
      getVideo: () => videoEl,
      FormData,
      onSourceText: (text) => {
        callbacks.setCurrentTexts?.(text, callbacks.getCurrentTexts?.().target || "");
        callbacks.onSourceText?.(text);
      },
      onTargetText: (text) => {
        callbacks.setCurrentTexts?.(callbacks.getCurrentTexts?.().source || "", text);
        callbacks.setTargetText?.(text);
        callbacks.setOverlayState?.("live");
      },
      // A request that hangs would leave the panel saying it is working
      // while nothing is happening, so the pipeline needs to know how long
      // to wait and how many times to try.
      requestTimeoutMs: Number(settings?.gatewayRequestTimeoutMs) > 0
        ? Number(settings.gatewayRequestTimeoutMs)
        : 45_000,
      requestAttempts: Number(settings?.gatewayRequestAttempts) > 0
        ? Number(settings.gatewayRequestAttempts)
        : 3,
      onError: (parsed) => {
        callbacks.setStatusText?.(parsed.user || "流程出错");
        callbacks.showToast?.(parsed.user, { cta: parsed.cta, ctaLabel: parsed.ctaLabel }, 6000);
      },
      onChunkDone: () => {},
    };
  }

  async function startSession(incomingSettings) {
    if (session || startAttempt) return { ok: false, error: "会话已在运行中。" };
    const attempt = {};
    startAttempt = attempt;
    try {
      return await startPipeline(incomingSettings);
    } finally {
      if (startAttempt === attempt) startAttempt = null;
    }
  }

  async function startPipeline(incomingSettings) {
    if (incomingSettings && typeof incomingSettings === "object") {
      settings = { ...(settings || {}), ...incomingSettings };
    } else if (typeof incomingSettings === "string") {
      settings = { ...(settings || {}), tier: incomingSettings };
    }

    const audioUtils = window.LumeoAudioUtils;
    const initialVid = audioUtils?.findVideo();
    if (initialVid) {
      videoEl = initialVid;
      initialVideoVolume = initialVid.volume;
      initialVideoMuted = initialVid.muted;
    }

    if (settings.tier === "caption") {
      if (!window.LumeoCaptionOrchestrator) {
        return { ok: false, error: "LumeoCaptionOrchestrator 未加载" };
      }
      videoEl = videoEl || audioUtils?.findVideo();
      const token = ++pageToken;
      let switchingToStandard = false;
      // What was true of the last video says nothing about this one, so
      // the reasons start over for every session.
      captionDiagnostics = {};
      return window.LumeoCaptionOrchestrator.start({
        getSession: () => session,
        setActivePipeline: (p) => { if (token === pageToken) activeStartingPipeline = p; },
        getSettings: () => settings,
        getPageToken: () => pageToken,
        getVideo: () => videoEl,
        getDiagnostics: () => captionDiagnostics,
        resetDiagnostics: () => { captionDiagnostics = {}; },
        getElements: () => callbacks.getElements?.(),
        getLangName: (code) => langNameFor(code),
        getTranscriptController: () => callbacks.getTranscriptController?.() || null,
        applyTierToolbar: () => callbacks.applyTierToolbar?.(),
        setStatusText: (txt) => callbacks.setStatusText?.(txt),
        setOverlayState: (st) => callbacks.setOverlayState?.(st),
        showToast: (txt, o, d) => callbacks.showToast?.(txt, o, d),
        setTargetCue: (cue) => callbacks.setTargetCue?.(cue),
        setTargetText: (txt) => callbacks.setTargetText?.(txt),
        setCaptionFallbackChoice: (choice) => callbacks.setCaptionFallbackChoice?.(choice),
        applySourceVisibility: () => callbacks.applySourceVisibility?.(),
        removeOverlay: () => callbacks.removeOverlay?.(),
        buildOverlay: () => callbacks.buildOverlay?.(),
        captureWithRetry: audioUtils?.captureWithRetry,
        readYTCaptions: window.LumeoCaptions?.readYTCaptions || (() => ""),
        onSessionCreated: (newSession) => {
          session = newSession;
          if (!newSession?.choiceOnly) callbacks.setCaptionFallbackChoice?.(null);
        },
        onSessionEnded: (reason, msg) => { stopSession(reason); callbacks.emitEnded?.(msg || reason); },
        onStateChange: (partial) => { callbacks.emitState?.(partial); },
        onUpdateSettings: (newSettings) => { callbacks.notifyBackground?.({ type: "UPDATE_SETTINGS", settings: newSettings }); },
        onSwitchToStandard: async (requestKymaKey) => {
          const fallbackSession = session;
          if (!fallbackSession?.choiceOnly || switchingToStandard) return;
          switchingToStandard = true;
          try {
            let kymaKey = settings.kymaKey || (settings.gatewayToken || "");
            const hasGateway = !!String(settings.gatewayBaseUrl || "").trim();
            if (!kymaKey && !hasGateway) {
              // No usable credential yet: ask the background for the Kyma key.
              // An empty answer still has to reach startStandardSession, so the
              // user sees the "add your key" hint instead of a silent no-op.
              kymaKey = (await requestKymaKey()) || "";
            }
            if (session !== fallbackSession) return;
            const reply = await startStandardSession(fallbackSession, kymaKey);
            if (reply?.ok) {
              callbacks.setCaptionFallbackChoice?.(null);
            } else if (session === fallbackSession) {
              callbacks.setStatusText?.("选择兜底方案");
              callbacks.setOverlayState?.("error");
              callbacks.showToast?.(reply?.error || "无法启动标准配音。", 7000);
            }
          } finally {
            switchingToStandard = false;
          }
        },
        setCurrentTexts: (src, tgt) => callbacks.setCurrentTexts?.(src, tgt),
        getCurrentTexts: () => callbacks.getCurrentTexts?.() || { source: "", target: "" },
        // Replacing a handler detaches the previous one, so a fallback path
        // inside one session never leaves two listeners on the video.
        setYTPauseHandler: (handler) => {
          if (videoEl && onYTPause) videoEl.removeEventListener("pause", onYTPause);
          onYTPause = handler;
          if (videoEl) videoEl.addEventListener("pause", onYTPause);
        },
        setYTPlayHandler: (handler) => {
          if (videoEl && onYTPlay) videoEl.removeEventListener("play", onYTPlay);
          onYTPlay = handler;
          if (videoEl) videoEl.addEventListener("play", onYTPlay);
        },
        setYTSeekHandler: (handler) => {
          if (videoEl && onYTSeeked) videoEl.removeEventListener("seeking", onYTSeeked);
          onYTSeeked = handler;
          if (videoEl) videoEl.addEventListener("seeking", onYTSeeked);
        }
      });
    }

    if (settings.tier === "standard") {
      return startStandardSession();
    }

    if (settings.tier !== "realtime") {
      return { ok: false, error: "未知档位：" + settings.tier };
    }

    if (!settings.kymaKey) {
      return {
        ok: false,
        error: "请在实时桥接中填入 Kyma 密钥，然后重新开始。",
        errorCode: "missing-realtime-key",
        missingProviders: ["kyma-realtime"],
        slotsMissingKeys: ["realtimeBridge"],
      };
    }

    const video = audioUtils?.findVideo();
    if (!video) return { ok: false, error: "这个页面上没有视频元素。" };
    videoEl = video;

    const token = ++pageToken;
    let stream;
    try {
      callbacks.buildOverlay?.();
      callbacks.setStatusText?.("正在获取音频");
      stream = await audioUtils.captureWithRetry(video);
    } catch (err) {
      if (token !== pageToken) return { ok: false, error: "启动已取消。" };
      callbacks.removeOverlay?.();
      return { ok: false, error: err.message || "无法捕获视频音频。请先点击视频的播放按钮，然后重试。" };
    }

    if (token !== pageToken) {
      disposeSession({ stream });
      return { ok: false, error: "启动已取消。" };
    }
    let newSession;
    try {
      newSession = await buildRealtimeSession(token, stream, {
        kymaKey: settings.kymaKey,
        targetLanguage: settings.targetLanguage,
        realtimeVoice: settings.realtimeVoice,
      });
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      if (token !== pageToken) return { ok: false, error: "启动已取消。" };
      const msg = err.cta ? `${err.message} (${err.cta})` : err.message;
      // The reason is said out loud before the panel goes away: without
      // it the viewer is left with a button that did nothing.
      callbacks.setStatusText?.(msg);
      callbacks.showToast?.(`⚠️ ${msg}`, 8000);
      callbacks.removeOverlay?.();
      return { ok: false, error: msg };
    }
    if (token !== pageToken) {
      disposeSession(newSession);
      return { ok: false, error: "在连接完成前已取消。" };
    }

    session = newSession;
    callbacks.applyTierToolbar?.();
    callbacks.setStatusText?.("翻译中");
    callbacks.setOverlayState?.("live");
    startHeartbeat(session.kymaSessionId, session.kymaKey);
    startSessionTimer();
    applyVolumes(settings.originalVolume, settings.voiceVolume);
    callbacks.applySourceVisibility?.();
    if (settings.showSource) callbacks.startCaptionPoll?.();

    onYTPause = () => {
      if (session?.remoteAudio) {
        session.remoteAudio.pause();
      }
      callbacks.setStatusText?.("已暂停");
      callbacks.setOverlayState?.("paused");
      callbacks.emitState?.({ paused: true, status: "已暂停" });
    };
    onYTPlay = () => {
      if (session?.remoteAudio) {
        session.remoteAudio.play().catch(() => {});
      }
      callbacks.setStatusText?.("翻译中");
      callbacks.setOverlayState?.("live");
      callbacks.emitState?.({ paused: false, status: "翻译中" });
    };
    video.addEventListener("pause", onYTPause);
    video.addEventListener("play", onYTPlay);

    callbacks.emitState?.({ running: true, paused: false, status: "翻译中" });
    return { ok: true };
  }

  function disposeSession(s, options = {}) {
    if (!s || s._lumeoDisposed) return;
    s._lumeoDisposed = true;
    try { s.pipeline?.stop?.(); } catch {}
    try { s.sttLoop?.stop?.(); } catch {}
    if (s.captionTimer) {
      try { clearInterval(s.captionTimer); } catch {}
      s.captionTimer = null;
    }
    s.stopFlag = true;
    window.LumeoStandardPipeline?.stopDubPlayback?.(s);
    window.LumeoStandardPipeline?.resetDubState?.(s, s.nextChunkIndex);
    // The buffered controller may have slowed the picture down; hand it back
    // to the browser at normal speed.
    try {
      if (video) video.playbackRate = 1;
    } catch {}
    try { s.abortController?.abort(); } catch {}
    try {
      if (s.activeRecorder && s.activeRecorder.state !== "inactive") {
        s.activeRecorder.stop();
      }
    } catch {}
    try {
      if (s.remoteAudio) {
        s.remoteAudio.pause();
        s.remoteAudio.srcObject = null;
        s.remoteAudio.remove();
        s.remoteAudio = null;
      }
    } catch {}
    try { s.outputGain?.disconnect(); } catch {}
    try {
      if (s.audioCtx && s.audioCtx.state !== "closed") {
        s.audioCtx.close()?.catch?.(() => {});
      }
    } catch {}
    try { s.dc?.close(); } catch {}
    try { s.pc?.close(); } catch {}
    try {
      if (options.stopTracks !== false && s.stream) {
        s.stream.getTracks().forEach((t) => {
          try { t.stop(); } catch {}
        });
      }
    } catch {}
    if (s.kymaSessionId) {
      void window.LumeoKyma?.endSession(s.kymaSessionId, s.kymaKey);
    }
  }

  function stopSession(reason = "stop") {
    pageToken += 1;
    startAttempt = null;
    clearSessionTimer();
    stopHeartbeat();
    callbacks.stopCaptionPoll?.();
    if (videoEl) {
      if (onYTPause) videoEl.removeEventListener("pause", onYTPause);
      if (onYTPlay) videoEl.removeEventListener("play", onYTPlay);
      if (onYTSeeked) {
        videoEl.removeEventListener("seeked", onYTSeeked);
        videoEl.removeEventListener("seeking", onYTSeeked);
      }
      if (reason !== "restart") {
        videoEl.muted = initialVideoMuted;
        videoEl.volume = initialVideoVolume;
        videoEl = null;
      }
    }
    if (reason !== "restart") {
      initialVideoVolume = 1.0;
      initialVideoMuted = false;
    }
    onYTPause = null;
    onYTPlay = null;
    onYTSeeked = null;
    if (activeStartingPipeline) {
      try { activeStartingPipeline.stop(); } catch {}
      activeStartingPipeline = null;
    }
    if (session) {
      disposeSession(session);
      session = null;
    }
    if (prevSession) {
      disposeSession(prevSession);
      prevSession = null;
    }
    callbacks.onSessionStopped?.();
    if (reason !== "restart") {
      callbacks.removeOverlay?.();
    }
  }

  async function restartSession(nextSettings) {
    stopSession("restart");
    return startSession(nextSettings || settings);
  }

  function applySettingsLive(newSettings) {
    const prev = settings || {};
    settings = { ...prev, ...newSettings };
    if ("tier" in newSettings && newSettings.tier !== prev.tier && session) {
      callbacks.showToast?.("切换档位需要先停止再重新开始", 5000);
    }
    callbacks.onSettingsUpdated?.(newSettings, prev);
    if (session?.type === "caption") {
      if (
        ("targetLanguage" in newSettings && newSettings.targetLanguage !== prev.targetLanguage) ||
        ("secondaryLanguage" in newSettings && newSettings.secondaryLanguage !== prev.secondaryLanguage)
      ) {
        void restartSession({ ...settings, ...newSettings });
      }
    } else if (session?.type !== "standard") {
      if (
        ("targetLanguage" in newSettings && newSettings.targetLanguage !== prev.targetLanguage) ||
        ("realtimeVoice" in newSettings && newSettings.realtimeVoice !== prev.realtimeVoice)
      ) {
        void requestHandover(newSettings, prev);
      }
    }
    if ("originalVolume" in newSettings || "voiceVolume" in newSettings || "muteOriginal" in newSettings) {
      applyVolumes(settings.originalVolume, settings.voiceVolume);
    }
  }

  window.LumeoSessionManager = {
    __loaded: true,
    init,
    getSession,
    getPrevSession,
    getPageToken,
    getSettings,
    setSettings,
    getVideoEl,
    setVideoEl,
    incrementPageToken,
    startSession,
    stopSession,
    restartSession,
    requestHandover,
    applySettingsLive,
    isStarting: () => !!(startAttempt || activeStartingPipeline),
    applyVolumes,
    computeGain,
    // Exposed so the lookup can be checked directly: the settings page
    // offers region variants such as "zh-CN" that the table above is not
    // keyed by.
    langNameFor,
    __langNameLookup: LANG_NAME_LOOKUP,
  };
})();
