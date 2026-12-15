// pipelines/caption-orchestrator.js

(() => {
  // Ask the background for a single provider key when a fallback path needs
  // one. Content scripts must not read the whole storage area, and the
  // background only serves this to YouTube senders.
  function requestProviderKey(name) {
    return new Promise((resolve) => {
      try {
        const reply = chrome.runtime.sendMessage(
          { type: "GET_PROVIDER_KEY", key: name },
          (response) => {
            void chrome.runtime.lastError;
            resolve(response?.ok ? String(response.key || "") : "");
          },
        );
        if (reply && typeof reply.catch === "function") reply.catch(() => resolve(""));
      } catch {
        resolve("");
      }
    });
  }

  // The background serves a key only to the provider that is selected, so the
  // fallback provider has to be selected before its key is requested.
  async function selectSttProviderKey(settings, providerId, keyName, ctx) {
    if (settings[keyName]) return true;
    try {
      await globalThis.LumeoBrowserApi?.sendRuntimeMessage?.({
        type: "UPDATE_SETTINGS",
        settings: { sttProvider: providerId },
      });
    } catch {}
    const key = await requestProviderKey(keyName);
    if (!key) return false;
    // The settings update above may have replaced the live settings object.
    for (const target of [settings, ctx?.getSettings?.()]) {
      if (!target) continue;
      target[keyName] = key;
      target.sttProvider = providerId;
    }
    return true;
  }

  const MAX_SPEECH_RATE = 2.0;
  // Speech units per second at 1.0x: words for most languages, syllables for
  // Vietnamese (space-separated), characters for zh/ja.
  const NATURAL_PACE = { default: 2.8, vi: 4.0, zh: 5.5, ja: 6.5 };
  const BAKED_RATE_PROVIDERS = new Set(["google-cloud", "openai-tts", "openai"]);
  const MAX_LEAD_SECONDS = 0.4;
  const LATE_START_SECONDS = 0.4;
  const STALE_GAP_SECONDS = 1.5;
  const CAPTION_TICK_MS = 80;

// The platform the page is on, for the messages that name it.
  function adapterPlatform() {
    try {
      return window.LumeoPlatformAdapters?.getAdapter?.()?.name || null;
    } catch {
      return null;
    }
  }

  window.LumeoCaptionOrchestrator = {
    missingCaptionDependencies() {
      const required = [
        ["LumeoTranslate", window.LumeoTranslate],
        ["LumeoSrtExport", window.LumeoSrtExport],
        ["LumeoTTS", window.LumeoTTS],
        ["LumeoSonioxSTT", window.LumeoSonioxSTT],
        ["LumeoCaptions", window.LumeoCaptions],
        ["LumeoCaptionPipeline", window.LumeoCaptionPipeline],
      ];
      return required.filter(([, value]) => !value).map(([name]) => name);
    },

    async enableYouTubeCaptions() {
      const button = document.querySelector(".ytp-subtitles-button");
      if (!button) return false;
      const label = button.getAttribute("aria-label") || "";
      if (/unavailable/i.test(label)) return false;
      if (button.getAttribute("aria-pressed") !== "true") {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 900));
      }
      return button.getAttribute("aria-pressed") === "true";
    },

    async translateLiveCaptionLine(text, ctx) {
      const settings = ctx.getSettings();
      const [translated] = await window.LumeoTranslate.translateBatch([text], settings.targetLanguage || "en", {
        provider: settings.translateProvider || "google-free",
        targetLanguageName: ctx.getLangName(settings.targetLanguage) || settings.targetLanguage || "English",
        openaiKey: settings.openaiKey,
        openaiModel: settings.openaiModel,
        geminiKey: settings.geminiKey,
        geminiModel: settings.geminiModel,
        openRouterKey: settings.openRouterKey,
        openRouterModel: settings.openRouterModel,
        groqApiKey: settings.groqApiKey,
        groqModel: settings.groqModel,
        googleCloudKey: settings.googleCloudKey,
        libreTranslateUrl: settings.libreTranslateUrl,
        libreTranslateKey: settings.libreTranslateKey,
        customProxyBaseUrl: settings.customProxyBaseUrl,
        customProxyApiKey: settings.customProxyApiKey,
        customProxyModelId: settings.customProxyModelId,
        gatewayBaseUrl: settings.gatewayBaseUrl,
        context: settings.translationContext,
      });
      return translated || text;
    },

    async appendLiveSttCue(video, pipeline, sourceText, ctx) {
      const session = ctx.getSession();
      const settings = ctx.getSettings();
      const clean = String(sourceText || "").trim();
      if (!clean || session?.type !== "caption" || !session.liveStt) return;

      const start = video.currentTime || 0;
      const cue = { start, end: start + 4, text: clean, translated: clean };
      try {
        cue.translated = await this.translateLiveCaptionLine(clean, ctx);
      } catch {
        cue.translated = clean;
      }

      if (session?.type !== "caption" || !session.liveStt) return;
      cue.end = Math.max(video.currentTime || cue.end, cue.start + 2);
      session.cues.push(cue);
      pipeline.cues = session.cues;

      ctx.setCurrentTexts(cue.text, cue.translated);
      ctx.setTargetCue(cue);

      const elements = ctx.getElements();
      if (elements.source && settings.showSource) {
        elements.source.textContent = cue.text.slice(-260);
      }

      const transcript = ctx.getTranscriptController();
      transcript?.appendCaptionRow(cue, session.cues.length - 1);
      transcript?.updateCaptionTranscriptCount(session.cues.length);
      transcript?.updateCaptionTranscriptHighlight(session.cues.length - 1);

      if (settings.captionTtsProvider && settings.captionTtsProvider !== "off") {
        pipeline.speakCue(cue, {
          provider: settings.captionTtsProvider,
          targetLanguage: settings.targetLanguage || "en",
          googleCloudKey: settings.googleCloudKey,
          openaiKey: settings.openaiKey,
          customTtsBaseUrl: settings.customTtsBaseUrl,
          gatewayBaseUrl: settings.gatewayBaseUrl,
          customTtsVoiceId: settings.customTtsVoiceId,
          customTtsApiKey: settings.customTtsApiKey,
          customTtsModelId: settings.customTtsModelId,
          voiceName: settings.standardVoice,
          rate: window.LumeoCaptionOrchestrator.resolveSpeechRate({ settings }),
          volume: Math.min((settings.voiceVolume ?? 100) / 100, 1),
          onSkip: () => ctx.showToast("⚠️ 朗读跟不上视频速度，已跳过最早的一句。", 3500),
          onFailover: () => {
            ctx.showToast("⚠️ 语音服务出错，已临时改用浏览器朗读。", 5000);
          },
        }).catch(() => { });
      }
    },

    renderCaptionFallbackChoice(video, token, pipeline, reason, diagnostics, ctx) {
      const session = {
        token,
        type: "caption",
        choiceOnly: true,
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        kymaKey: null,
        stream: null,
        pc: null,
        dc: null,
      };
      ctx.onSessionCreated(session);
      ctx.applyTierToolbar();
      ctx.setStatusText("选择兜底方案");
      ctx.setOverlayState("error");

      const elements = ctx.getElements();
      if (elements.history) elements.history.hidden = true;

      const wrap = window.LumeoCaptionFallbackChoice.create({
        reason,
        diagnostics,
        onChromeLiveCaption: async () => {
          const reply = await globalThis.LumeoBrowserApi
            .sendRuntimeMessage({ type: "OPEN_CHROME_ACCESSIBILITY_SETTINGS" }).catch(() => null);
          if (token !== ctx.getPageToken()) return;
          if (!reply?.ok) {
            ctx.showToast(reply?.error || "无法打开 Chrome 无障碍设置。", 7000);
            return;
          }
          ctx.showToast("⚡ 已打开 Chrome 设置。请开启「实时字幕」以获得免费离线语音识别。", 8000);
          ctx.onSessionEnded("chrome-live-caption", "正在使用 Chrome 实时字幕");
        },
        onGemini: () => this.startGeminiChoice(video, token, pipeline, reason, ctx),
        onGroq: () => this.startGroqChoice(video, token, pipeline, reason, ctx),
        onOpenAI: () => this.startOpenAIChoice(video, token, pipeline, reason, ctx),
        onSoniox: () => this.startSonioxChoice(video, token, pipeline, reason, ctx),
        onStandard: () => ctx.onSwitchToStandard(() => requestProviderKey("kymaKey")),
        onRetry: () => this.retryCaptionChoice(pipeline, ctx),
        onCancel: () => ctx.onSessionEnded("caption-fallback-cancel", "已取消字幕兜底方案。"),
      });
      ctx.setCaptionFallbackChoice(wrap);

      ctx.onStateChange({
        running: true,
        paused: false,
        status: "选择兜底方案",
        errorMessage: "",
        errorCode: "missing-caption-track",
        missingProviders: ["soniox", "kyma"],
        slotsMissingKeys: [],
      });
    },

    async startGeminiChoice(video, token, pipeline, reason, ctx) {
      const settings = ctx.getSettings() || {};
      await selectSttProviderKey(settings, "gemini-stt", "geminiKey", ctx);
      if (!settings.geminiKey) {
        ctx.showToast("请在 Lumeo 设置中填入 Gemini 密钥。", 7000);
        ctx.onStateChange({
          running: true,
          status: "填入 Gemini 密钥",
          errorMessage: "",
          errorCode: "missing-caption-track",
          missingProviders: ["gemini-stt"],
          slotsMissingKeys: ["stt"],
        });
        return;
      }
      const reply = await this.startCaptionGeminiFallback(video, token, pipeline, reason, ctx);
      if (!reply?.ok) {
        ctx.showToast(reply?.error || "无法启动 Gemini 语音识别兜底。", 7000);
        ctx.onStateChange({ running: false, status: "Gemini 出错", errorMessage: reply?.error || "Gemini 出错" });
      }
    },

    async startOpenAIChoice(video, token, pipeline, reason, ctx) {
      const settings = ctx.getSettings() || {};
      await selectSttProviderKey(settings, "openai-whisper", "openaiKey", ctx);
      if (!settings.openaiKey) {
        ctx.showToast("请在 Lumeo 设置中填入 OpenAI 密钥。", 7000);
        ctx.onStateChange({
          running: true,
          status: "填入 OpenAI 密钥",
          errorMessage: "",
          errorCode: "missing-caption-track",
          missingProviders: ["openai-whisper"],
          slotsMissingKeys: ["stt"],
        });
        return;
      }
      const reply = await this.startCaptionOpenAIFallback(video, token, pipeline, reason, ctx);
      if (!reply?.ok) {
        ctx.showToast(reply?.error || "无法启动 OpenAI Whisper 兜底。", 7000);
        ctx.onStateChange({ running: false, status: "OpenAI 出错", errorMessage: reply?.error || "OpenAI 出错" });
      }
    },

    async startGroqChoice(video, token, pipeline, reason, ctx) {
      const settings = ctx.getSettings() || {};
      await selectSttProviderKey(settings, "groq-whisper", "groqApiKey", ctx);
      if (!settings.groqApiKey) {
        ctx.showToast("请在 Lumeo 设置中填入 Groq 密钥。", 7000);
        ctx.onStateChange({
          running: true,
          status: "填入 Groq 密钥",
          errorMessage: "",
          errorCode: "missing-caption-track",
          missingProviders: ["groq-whisper"],
          slotsMissingKeys: ["stt"],
        });
        return;
      }
      const reply = await this.startCaptionGroqFallback(video, token, pipeline, reason, ctx);
      if (!reply?.ok) {
        ctx.showToast(reply?.error || "无法启动 Groq Whisper 兜底。", 7000);
        ctx.onStateChange({ running: false, status: "Groq 出错", errorMessage: reply?.error || "Groq 出错" });
      }
    },

    async startSonioxChoice(video, token, pipeline, reason, ctx) {
      const settings = ctx.getSettings() || {};
      await selectSttProviderKey(settings, "soniox", "sonioxApiKey", ctx);
      if (!settings.sonioxApiKey) {
        ctx.showToast("请在 Lumeo 设置中填入 Soniox 密钥。", 7000);
        ctx.onStateChange({
          running: true,
          status: "填入 Soniox 密钥",
          errorMessage: "",
          errorCode: "missing-caption-track",
          missingProviders: ["soniox"],
          slotsMissingKeys: ["stt"],
        });
        return;
      }
      const reply = await this.startCaptionSonioxFallback(video, token, pipeline, reason, ctx);
      if (!reply?.ok) {
        ctx.showToast(reply?.error || "无法启动 Soniox 兜底。", 7000);
        ctx.onStateChange({ running: false, status: "Soniox 出错", errorMessage: reply?.error || "Soniox 出错" });
      }
    },

    async retryCaptionChoice(pipeline, ctx) {
      pipeline.stop?.();
      ctx.onSessionCreated(null);
      const reply = await this.start(ctx);
      if (!reply?.ok) ctx.showToast(reply?.error || "重试失败。", 7000);
    },

    // A video that has no subtitles at all will never produce a caption, so
    // waiting for the live DOM to show one only wastes the viewer's time. The
    // platform tells us up front whether a track exists: YouTube answers with
    // its track list, Bilibili with an empty subtitle list from the player
    // API. When we can prove there is no track, the choice panel appears
    // straight away with the standard dub offered, instead of after a
    // nine second wait that ends in the same panel.
    async detectMissingSubtitleTrack(ctx) {
      const adapter = window.LumeoPlatformAdapters?.getAdapter();
      if (!adapter) return false;
      const diagnostics = ctx.getDiagnostics?.() || {};

      if (adapter.name === "bilibili") {
        // The player API is answered by more than one backend and they do
        // not all carry the same data, so the question is asked a few times
        // and only a track whose address names this video counts. A track
        // from another video is not this video's track, whatever the listing
        // said.
        //
        // The helpers live with the rest of the Bilibili code so both this
        // probe and the subtitle fetch ask the question the same way.
        const ids = window.LumeoCaptions?.readBilibiliIds?.();
        if (!ids?.aid || !ids?.cid) return false;
        let sawTrack = false;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          let payload = null;
          try {
            payload = await window.LumeoCaptions.fetchBilibiliPlayerPayload?.(
              ids.aid, ids.cid, "include"
            );
          } catch {
            payload = null;
          }
          if (!payload) {
            // The wait is jittered: the backend that answers is picked at
            // random, and a fixed wait makes the attempts land in step.
            await new Promise((resolve) => setTimeout(resolve, 300 + Math.floor(Math.random() * 400)));
            continue;
          }
          const tracks = payload?.data?.subtitle?.subtitles || [];
          const mine = tracks.filter((track) =>
            window.LumeoCaptions.bilibiliUrlMatchesVideo?.(
              String(track?.subtitle_url || ""), ids.aid, ids.cid
            )
          );
          if (!mine.length) {
            await new Promise((resolve) => setTimeout(resolve, 300 + Math.floor(Math.random() * 400)));
            continue;
          }
          sawTrack = true;
          break;
        }
        if (sawTrack) return false;
        // No attempt produced a track that belongs to this video.
        diagnostics.reason = "no-subtitle-track";
        diagnostics.platform = "bilibili";
        // The shared object carries the same facts, so a reader that looks
        // there sees them too.
        const shared = ctx.getDiagnostics?.();
        if (shared && shared !== diagnostics) {
          shared.reason = "no-subtitle-track";
          shared.platform = "bilibili";
        }
        return true;
      }

      if (adapter.name === "youtube") {
        // YouTube lists its tracks in the player response. If that response
        // exists and carries an empty track list, there is nothing to read.
        try {
          const renderer = window.ytInitialPlayerResponse?.captions?.playerCaptionsTracklistRenderer;
          if (!renderer) return false;
          const tracks = renderer.captionTracks;
          const empty = Array.isArray(tracks) && tracks.length === 0;
          if (empty) {
            diagnostics.reason = "no-subtitle-track";
            diagnostics.platform = "youtube";
          }
          return empty;
        } catch {
          return false;
        }
      }

      return false;
    },

    async startCaptionDomFallback(video, token, pipeline, reason, diagnostics, ctx) {
      // The platform is named in the messages, so a Bilibili page must not
      // talk about YouTube.
      const platformLabel = adapterPlatform() === "bilibili" ? "B站" : "YouTube";

      // If the failure already says the video has no subtitle track, the
      // live DOM will never show a caption either. The choice panel appears
      // straight away rather than after the nine second wait below.
      //
      // The reason comes from the caption fetch, which asked the platform
      // and knows. Asking again would double the wait for the same answer.
      const alreadyKnown = diagnostics?.reason === "no-subtitle-track";
      const missingTrack = alreadyKnown
        ? true
        : await this.detectMissingSubtitleTrack(ctx).catch(() => false);
      if (missingTrack && token === ctx.getPageToken()) {
        // The panel reads the diagnostics that came with the failure, so
        // the reason has to be written into that object. The shared one
        // carries it too, so a later reader sees the same facts.
        diagnostics.reason = diagnostics.reason || "no-subtitle-track";
        diagnostics.platform = diagnostics.platform || adapterPlatform();
        this.renderCaptionFallbackChoice(
          video,
          token,
          pipeline,
          reason,
          diagnostics,
          ctx
        );
        return { ok: false, error: "这个视频没有字幕轨。" };
      }

      const captionsEnabled = await this.enableYouTubeCaptions();
      if (token !== ctx.getPageToken()) return { ok: false, error: "会话已过期。" };

      const session = {
        token,
        type: "caption",
        liveDomCc: true,
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        lastDomText: "",
        lastDomAt: Date.now(),
        cues: [],
        kymaKey: null,
        stream: null,
        pc: null,
        dc: null,
      };
      ctx.onSessionCreated(session);
      ctx.setCurrentTexts("", "");
      ctx.applyTierToolbar();
      ctx.applySourceVisibility();

      const transcript = ctx.getTranscriptController();
      transcript?.renderCaptionTranscript(session.cues);
      ctx.setStatusText(captionsEnabled ? `${platformLabel}字幕（实时）` : "正在等待字幕");
      ctx.setOverlayState("connecting");
      ctx.setTargetText(`正在等待 ${platformLabel}字幕...`);
      ctx.onStateChange({ running: true, paused: false, status: `字幕生成中（${platformLabel} CC）` });

      let translating = false;
      const startedAt = Date.now();
      const settings = ctx.getSettings();
      const elements = ctx.getElements();

      const tick = async () => {
        const currentSession = ctx.getSession();
        if (currentSession?.type !== "caption" || !currentSession.liveDomCc || currentSession.token !== token) return;
        const text = ctx.readYTCaptions();
        if (!text) {
          if (!currentSession.cues.length && Date.now() - startedAt > 9000) {
            if (currentSession.captionTimer) {
              clearInterval(currentSession.captionTimer);
              currentSession.captionTimer = null;
            }
            this.renderCaptionFallbackChoice(
              video,
              token,
              pipeline,
              captionsEnabled
                ? `${reason} ${platformLabel} CC 打开了，但没有渲染出字幕文字。`
                : `${reason} ${platformLabel}没有可用的字幕。`,
              diagnostics,
              ctx
            );
          }
          return;
        }
        currentSession.lastDomAt = Date.now();
        if (text === currentSession.lastDomText || translating) return;
        currentSession.lastDomText = text;
        translating = true;
        const start = video.currentTime || 0;
        const cue = { start, end: start + 3, text, translated: text };
        try {
          cue.translated = await this.translateLiveCaptionLine(text, ctx);
        } catch {
          cue.translated = text;
        } finally {
          translating = false;
        }

        const latestSession = ctx.getSession();
        if (latestSession?.type !== "caption" || !latestSession.liveDomCc || latestSession.token !== token) return;
        cue.end = Math.max(video.currentTime || cue.end, cue.start + 1.5);
        latestSession.cues.push(cue);
        pipeline.cues = latestSession.cues;

        ctx.setCurrentTexts(cue.text, cue.translated);
        ctx.setTargetCue(cue);
        const liveSettings = ctx.getSettings() || settings;
        if (elements.source && liveSettings.showSource) elements.source.textContent = cue.text.slice(-260);

        transcript?.appendCaptionRow(cue, latestSession.cues.length - 1);
        transcript?.updateCaptionTranscriptCount(latestSession.cues.length);
        transcript?.updateCaptionTranscriptHighlight(latestSession.cues.length - 1);

        if (liveSettings.captionTtsProvider && liveSettings.captionTtsProvider !== "off") {
          pipeline.speakCue(cue, {
            provider: liveSettings.captionTtsProvider,
            targetLanguage: liveSettings.targetLanguage || "en",
            googleCloudKey: liveSettings.googleCloudKey,
            openaiKey: liveSettings.openaiKey,
            customTtsBaseUrl: liveSettings.customTtsBaseUrl,
            gatewayBaseUrl: liveSettings.gatewayBaseUrl,
            customTtsVoiceId: liveSettings.customTtsVoiceId,
            customTtsApiKey: liveSettings.customTtsApiKey,
            voiceName: liveSettings.standardVoice,
            rate: window.LumeoCaptionOrchestrator.resolveSpeechRate({ settings: liveSettings }),
            volume: Math.min((liveSettings.voiceVolume ?? 100) / 100, 1),
            onSkip: () => ctx.showToast("⚠️ 朗读跟不上视频速度，已跳过最早的一句。", 3500),
          }).catch(() => { });
        }
        ctx.setStatusText(`${platformLabel}字幕（实时）`);
        ctx.setOverlayState("live");
      };

      session.captionTimer = setInterval(() => { void tick(); }, 350);
      void tick();

      ctx.setYTPauseHandler(() => {
        window.LumeoTTS?.stop?.();
        ctx.setStatusText("已暂停");
        ctx.setOverlayState("paused");
        ctx.onStateChange({ paused: true, status: "已暂停" });
      });
      ctx.setYTPlayHandler(() => {
        ctx.setStatusText(`${platformLabel}字幕（实时）`);
        ctx.setOverlayState("live");
        ctx.onStateChange({ paused: false, status: `字幕生成中（${platformLabel} CC）` });
      });

      return { ok: true };
    },

    async startCaptionGeminiFallback(video, token, pipeline, reason, ctx) {
      if (!window.LumeoGeminiSTT) {
        ctx.removeOverlay();
        return { ok: false, error: "Gemini 语音识别服务未加载。" };
      }
      ctx.setStatusText("Gemini 语音识别");
      ctx.setOverlayState("connecting");
      ctx.showToast(reason ? `${reason} Starting Gemini Audio fallback.` : "正在启动 Gemini 音频兜底。", 5000);

      let stream;
      try {
        stream = await ctx.captureWithRetry(video);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }

      const session = {
        token,
        type: "caption",
        liveStt: true,
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        cues: [],
        kymaKey: null,
        stream,
        pc: null,
        dc: null,
        sttLoop: null,
      };
      ctx.onSessionCreated(session);
      ctx.applyTierToolbar();
      ctx.getTranscriptController()?.renderCaptionTranscript(session.cues);

      const settings = ctx.getSettings();
      try {
        const loop = window.LumeoGeminiSTT.create({
          stream,
          apiKey: settings.geminiKey,
          model: settings.geminiModel,
          language: settings.sourceLanguage || "",
          onText: (result) => {
            void this.appendLiveSttCue(video, pipeline, result?.text || "", ctx);
          },
          onError: (err) => {
            ctx.setStatusText("Gemini 出错");
            ctx.showToast(err?.message || "Gemini 语音识别出错", 7000);
            ctx.onStateChange({ running: false, paused: false, status: "Gemini 出错", errorMessage: err?.message || "Gemini 语音识别出错" });
          },
        });
        session.sttLoop = loop;
        loop.start();
      } catch (err) {
        stream.getTracks().forEach((track) => track.stop());
        ctx.removeOverlay();
        return { ok: false, error: err?.message || String(err) };
      }

      ctx.setStatusText("Gemini AI 实时");
      ctx.setOverlayState("live");
      ctx.onStateChange({ running: true, paused: false, status: "字幕生成中（Gemini 语音识别）" });
      return { ok: true };
    },

    async startCaptionOpenAIFallback(video, token, pipeline, reason, ctx) {
      if (!window.LumeoGroqSTT) {
        ctx.removeOverlay();
        return { ok: false, error: "Whisper 语音识别服务未加载。" };
      }
      ctx.setStatusText("OpenAI Whisper");
      ctx.setOverlayState("connecting");
      ctx.showToast(reason ? `${reason} Starting OpenAI Whisper fallback.` : "正在启动 OpenAI Whisper 兜底。", 5000);

      let stream;
      try {
        stream = await ctx.captureWithRetry(video);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }

      const session = {
        token,
        type: "caption",
        liveStt: true,
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        cues: [],
        kymaKey: null,
        stream,
        pc: null,
        dc: null,
        sttLoop: null,
      };
      ctx.onSessionCreated(session);
      ctx.applyTierToolbar();
      ctx.getTranscriptController()?.renderCaptionTranscript(session.cues);

      const settings = ctx.getSettings();
      try {
        const loop = window.LumeoGroqSTT.create({
          stream,
          apiKey: settings.openaiKey,
          provider: "openai",
          model: "whisper-1",
          language: settings.sourceLanguage || "",
          onText: (result) => {
            void this.appendLiveSttCue(video, pipeline, result?.text || "", ctx);
          },
          onError: (err) => {
            ctx.setStatusText("OpenAI 出错");
            ctx.showToast(err?.message || "OpenAI Whisper 出错", 7000);
            ctx.onStateChange({ running: false, paused: false, status: "OpenAI 出错", errorMessage: err?.message || "OpenAI Whisper 出错" });
          },
        });
        session.sttLoop = loop;
        loop.start();
      } catch (err) {
        stream.getTracks().forEach((track) => track.stop());
        ctx.removeOverlay();
        return { ok: false, error: err?.message || String(err) };
      }

      ctx.setStatusText("OpenAI Whisper 实时");
      ctx.setOverlayState("live");
      ctx.onStateChange({ running: true, paused: false, status: "字幕生成中（OpenAI 语音识别）" });
      return { ok: true };
    },

    async startCaptionGroqFallback(video, token, pipeline, reason, ctx) {
      if (!window.LumeoGroqSTT) {
        ctx.removeOverlay();
        return { ok: false, error: "Groq 兜底服务未加载。" };
      }
      ctx.setStatusText("Groq Whisper");
      ctx.setOverlayState("connecting");
      ctx.showToast(reason ? `${reason} Starting Groq Whisper fallback.` : "正在启动 Groq Whisper 兜底。", 5000);

      let stream;
      try {
        stream = await ctx.captureWithRetry(video);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }

      const session = {
        token,
        type: "caption",
        liveStt: true,
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        cues: [],
        kymaKey: null,
        stream,
        pc: null,
        dc: null,
        sttLoop: null,
      };
      ctx.onSessionCreated(session);
      ctx.applyTierToolbar();
      ctx.getTranscriptController()?.renderCaptionTranscript(session.cues);

      const settings = ctx.getSettings();
      try {
        const loop = window.LumeoGroqSTT.create({
          stream,
          apiKey: settings.groqApiKey,
          model: settings.groqSttModel || "whisper-large-v3-turbo",
          language: settings.sourceLanguage || "",
          onText: (result) => {
            void this.appendLiveSttCue(video, pipeline, result?.text || "", ctx);
          },
          onError: (err) => {
            ctx.setStatusText("Groq 出错");
            ctx.showToast(err?.message || "Groq Whisper 出错", 7000);
            ctx.onStateChange({ running: false, paused: false, status: "Groq 出错", errorMessage: err?.message || "Groq Whisper 出错" });
          },
        });
        session.sttLoop = loop;
        loop.start();
      } catch (err) {
        stream.getTracks().forEach((track) => track.stop());
        ctx.removeOverlay();
        return { ok: false, error: err?.message || String(err) };
      }

      ctx.setStatusText("Groq Whisper 实时");
      ctx.setOverlayState("live");
      ctx.onStateChange({ running: true, paused: false, status: "字幕生成中（Groq 语音识别）" });
      return { ok: true };
    },

    async startCaptionSonioxFallback(video, token, pipeline, reason, ctx) {
      if (!window.LumeoSonioxSTT) {
        ctx.removeOverlay();
        return { ok: false, error: "Soniox 兜底服务未加载。" };
      }
      ctx.setStatusText("Soniox 语音识别");
      ctx.setOverlayState("connecting");
      ctx.showToast(reason ? `${reason} Starting Soniox fallback.` : "正在启动 Soniox 兜底。", 5000);

      const session = {
        token,
        type: "caption",
        liveStt: true,
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        cues: [],
        tokenBuffer: [],
        kymaKey: null,
        stream: null,
        pc: null,
        dc: null,
        sttLoop: {
          stop: () => {
            try { window.LumeoSonioxSTT?.stop?.(); } catch {}
          },
        },
      };
      ctx.onSessionCreated(session);
      ctx.applyTierToolbar();
      ctx.getTranscriptController()?.renderCaptionTranscript(session.cues);

      const settings = ctx.getSettings();
      const elements = ctx.getElements();

      const flushBuffer = async () => {
        const currentSession = ctx.getSession();
        if (currentSession?.type !== "caption" || !currentSession.liveStt || !currentSession.tokenBuffer.length) return;
        const sourceText = currentSession.tokenBuffer.map((t) => t.text || "").join("").trim();
        currentSession.tokenBuffer = [];
        if (!sourceText) return;
        await this.appendLiveSttCue(video, pipeline, sourceText, ctx);
      };

      try {
        await window.LumeoSonioxSTT.start({
          apiKey: settings.sonioxApiKey,
          onStatus: (status) => {
            ctx.setStatusText(status === "connected" ? "Soniox 实时" : status || "Soniox 语音识别");
            ctx.setOverlayState("live");
            ctx.onStateChange({ running: true, paused: false, status: "字幕生成中（语音识别）" });
          },
          onError: (error) => {
            ctx.setStatusText("Soniox 出错");
            ctx.showToast(error || "Soniox 出错", 7000);
            ctx.onStateChange({ running: false, paused: false, status: "Soniox 出错", errorMessage: error || "Soniox 出错" });
          },
          onResult: (data) => {
            const currentSession = ctx.getSession();
            if (!currentSession) return;
            if (data?.finished) {
              void flushBuffer();
              return;
            }
            const tokens = (data?.tokens || []).filter((t) => t?.text && !String(t.text).startsWith("<"));
            const finals = tokens.filter((t) => t.is_final);
            if (finals.length) currentSession.tokenBuffer.push(...finals);
            const interim = tokens.filter((t) => !t.is_final).map((t) => t.text).join("").trim();
            const finalText = currentSession.tokenBuffer.map((t) => t.text || "").join("").trim();
            const preview = (finalText + " " + interim).trim();
            if (preview) {
              ctx.setCurrentTexts(preview, ctx.getCurrentTexts().target);
              ctx.setTargetText(preview);
              if (elements.source && settings.showSource) elements.source.textContent = preview.slice(-260);
            }
            if (/[.!?。！？]$/.test(finalText) || finalText.length > 120) {
              void flushBuffer();
            }
          },
        });
      } catch (err) {
        ctx.removeOverlay();
        return { ok: false, error: err?.message || String(err) };
      }

      ctx.setStatusText("Soniox 实时");
      ctx.setOverlayState("live");
      ctx.onStateChange({ running: true, paused: false, status: "字幕生成中（语音识别）" });
      return { ok: true };
    },

    // Speech units are what a voice spends time on: characters for zh/ja,
    // segmented words for Thai, whitespace tokens elsewhere.
    countSpeechUnits(text = "", targetLanguage = "en") {
      const clean = String(text || "").trim();
      if (!clean) return 0;
      const lang = String(targetLanguage || "en").split("-")[0].toLowerCase();
      if (lang === "zh" || lang === "ja") return clean.replace(/\s+/g, "").length;
      if (lang === "th") {
        const approx = Math.ceil(clean.replace(/\s+/g, "").length / 3.5);
        try {
          if (typeof Intl !== "undefined" && Intl.Segmenter) {
            return [...new Intl.Segmenter("th", { granularity: "word" }).segment(clean)]
              .filter((s) => s.isWordLike).length || approx;
          }
        } catch {}
        return approx;
      }
      return clean.split(/\s+/).length;
    },

    // Units per second a voice speaks at 1.0x. The table is only the starting
    // guess: once the active voice has spoken a few lines, its measured pace
    // replaces it (kept within a sane band of the default).
    speechPace(targetLanguage = "en", measured = null) {
      const lang = String(targetLanguage || "en").split("-")[0].toLowerCase();
      const base = NATURAL_PACE[lang] || NATURAL_PACE.default;
      const value = Number(measured);
      if (!Number.isFinite(value) || value <= 0) return base;
      return Math.min(base * 1.8, Math.max(base * 0.55, value));
    },

    estimateSpeechSeconds({ text = "", targetLanguage = "en", pace = null } = {}) {
      const units = this.countSpeechUnits(text, targetLanguage);
      return units > 0 ? units / this.speechPace(targetLanguage, pace) : 0;
    },

    // Rate at which a line ends exactly when its slot does. `duration` is in
    // video seconds, so a faster video leaves less real time to speak.
    fitRateForCue({ text = "", targetLanguage = "en", duration = 3.0, playbackRate = 1, pace = null } = {}) {
      const needed = this.estimateSpeechSeconds({ text, targetLanguage, pace });
      const rate = Number(playbackRate) || 1;
      const available = Number(duration) > 0 ? Number(duration) / rate : 3.0;
      if (!(needed > 0 && available > 0)) return 1.0;
      return this.rateForRemaining(needed, available);
    },

    // Never slower than natural speech, never faster than the product ceiling.
    rateForRemaining(neededSeconds, remainingSeconds) {
      const needed = Number(neededSeconds);
      const remaining = Number(remainingSeconds);
      if (!(needed > 0)) return 1.0;
      if (!(remaining > 0)) return MAX_SPEECH_RATE;
      return Math.min(MAX_SPEECH_RATE, Math.max(1.0, needed / remaining));
    },

    // Where a cue's speech slot ends, in video time. A line may use the
    // natural gap until the next cue starts, not only its own display window.
    cueSlotEnd(cue, nextCue) {
      const start = Number(cue?.start) || 0;
      const nextStart = Number(nextCue?.start);
      const cueEnd = Number(cue?.end);
      if (Number.isFinite(nextStart) && nextStart > start) return nextStart;
      return Number.isFinite(cueEnd) && cueEnd > start ? cueEnd : start + 3.0;
    },

    // A cue is stale once the video has moved past the point where the next
    // subtitle replaces it (plus a short grace period). Skipping stale cues is
    // what keeps the voice from drifting behind the subtitles.
    isCueStale(mediaNow, cue, graceSeconds = 0.25, nextCue = null) {
      const now = Number(mediaNow);
      if (!Number.isFinite(now)) return false;
      const start = Number(cue?.start) || 0;
      let end = cue?.end != null && Number(cue.end) > start ? Number(cue.end) : start + 3.0;
      const nextStart = Number(nextCue?.start);
      if (Number.isFinite(nextStart) && nextStart > start) {
        // Overlapping auto-caption cues end when the next one starts; a real
        // gap may be borrowed, but only briefly.
        end = Math.min(nextStart, end + STALE_GAP_SECONDS);
      }
      return now > end + (Number(graceSeconds) || 0);
    },

    // A line that starts late and could not get even a third of itself out
    // before its slot ends is dropped: speaking it would only push the next
    // line late as well.
    cannotFitLateCue({ lagSeconds = 0, neededSeconds = 0, remainingSeconds = 0 } = {}) {
      if (!(Number(lagSeconds) > LATE_START_SECONDS)) return false;
      return Number(remainingSeconds) * MAX_SPEECH_RATE < Number(neededSeconds) * 0.35;
    },

    isManualSpeed(settings = {}) {
      // The question of whether the speed is the user's own is asked in
      // one place, because two places used to ask it in two ways.
      const shared = window.LumeoAudioUtils?.isManualSpeechSpeed;
      if (typeof shared === "function") return shared(settings);
      const legacy = Number(settings.ttsRate);
      return settings.ttsSpeedMode === "manual"
        || (!settings.ttsSpeedMode && Number.isFinite(legacy) && legacy > 0);
    },

    // Auto mode adapts to the line and the time left; manual mode is a fixed
    // user speed (the old numeric `ttsRate` migrates to manual). Both clamp to
    // the 0.5-2.0 product band.
    resolveSpeechRate({ calculatedRate = 1, settings = {} } = {}) {
      if (this.isManualSpeed(settings)) {
        const legacy = Number(settings.ttsRate);
        const manual = Number(settings.ttsSpeed) > 0 ? Number(settings.ttsSpeed) : legacy;
        return Math.min(MAX_SPEECH_RATE, Math.max(0.5, Number.isFinite(manual) && manual > 0 ? manual : 1));
      }
      return Math.min(MAX_SPEECH_RATE, Math.max(1.0, Number(calculatedRate) || 1));
    },

    // Providers that bake the speaking rate into the generated clip (Google,
    // OpenAI) only hit their prefetched cache if playback asks for the exact
    // same rate. The clip player closes any remaining gap with playbackRate,
    // so a prefetched clip is always reused instead of synthesized again.
    // A manual speed is the user's choice, so a clip prefetched before the
    // speed was changed is not reused.
    selectCuePlaybackPlan({ plan, prefetchedPlan, provider = "", manual = false } = {}) {
      const reusePrefetched = !!(BAKED_RATE_PROVIDERS.has(provider) && prefetchedPlan)
        && (!manual || prefetchedPlan.rate === plan?.rate);
      return {
        rate: reusePrefetched ? prefetchedPlan.rate : plan?.rate,
        reusePrefetched,
      };
    },

    // Identifies the voice whose pace and start latency are being measured.
    speechVoiceKey(settings = {}) {
      return [
        settings.captionTtsProvider || "browser",
        settings.targetLanguage || "en",
        settings.standardVoice || settings.customTtsVoiceId || "",
      ].join("|");
    },

    // How early (real seconds) to ask for a line so it is heard on the cue
    // boundary. Measured per voice; capped so a bad sample cannot make the
    // voice run ahead of the subtitle.
    speechLeadSeconds(settings = {}) {
      const latency = Number(window.LumeoTTS?.getStartLatency?.(this.speechVoiceKey(settings)));
      if (!Number.isFinite(latency) || latency <= 0) return 0;
      return Math.min(MAX_LEAD_SECONDS, latency);
    },

    // Stable key for the prefetched plan of one cue. Start time + text means a
    // seek or retranslation never reuses the wrong clip.
    cueSpeechKey(cue, text) {
      return [
        (Number(cue?.start) || 0).toFixed(3),
        String(text ?? cue?.translated ?? cue?.text ?? "").trim(),
      ].join("\u0001");
    },

    // Build the rate/slot plan for one cue. Prefetch calls this for the whole
    // slot (`fromNow: false`); playback calls it for the time actually left.
    buildCueSpeechPlan(cue, nextCue, settings = {}, { videoNow = 0, videoRate = 1, fromNow = true, leadSeconds = 0 } = {}) {
      const text = String(cue?.translated || cue?.text || "").trim();
      if (!text) return null;
      const targetLanguage = settings.targetLanguage || "en";
      const start = Number(cue?.start) || 0;
      const slotEnd = this.cueSlotEnd(cue, nextCue);
      const duration = Math.max(0.5, slotEnd - start);
      const rate = Number(videoRate) || 1;
      const pace = window.LumeoTTS?.getPace?.(this.speechVoiceKey(settings)) ?? null;
      const units = this.countSpeechUnits(text, targetLanguage);
      const neededSeconds = this.estimateSpeechSeconds({ text, targetLanguage, pace });
      // Asked for early, a line still starts on its cue; asked for late, it
      // starts one start-latency from now.
      const fullSlot = (slotEnd - start) / rate;
      const remainingSeconds = fromNow
        ? Math.min(fullSlot, (slotEnd - (Number(videoNow) || 0)) / rate - (Number(leadSeconds) || 0))
        : fullSlot;
      const lagSeconds = Math.max(0, (Number(videoNow) || 0) - start) / rate;
      return {
        text,
        units,
        slotEnd,
        duration,
        neededSeconds,
        remainingSeconds,
        lagSeconds,
        rate: this.resolveSpeechRate({
          calculatedRate: this.rateForRemaining(neededSeconds, Math.max(0.5 / rate, remainingSeconds)),
          settings,
        }),
      };
    },

    // Pre-synthesize a future cue for network TTS providers. This removes the
    // network round-trip from the cue boundary, which is the main reason the
    // spoken voice used to trail the subtitle line.
    prefetchCueSpeech(cue, nextCue, settings = {}, video = null, ctx = null, session = null) {
      const provider = settings.captionTtsProvider;
      if (!cue?.translated || !provider || provider === "off" || provider === "browser") return false;
      const plans = session?.prefetchedTtsPlans
        || (session ? (session.prefetchedTtsPlans = new Map()) : null);
      const cueKey = this.cueSpeechKey(cue, cue.translated);
      // One plan per line. The measured pace moves a little after every clip;
      // re-planning would re-synthesize (and bill) the same line at a new rate.
      // A changed manual speed is the exception: the old plan no longer
      // matches what the user asked for.
      const known = plans?.get(cueKey);
      const speedChanged = known && this.isManualSpeed(settings)
        && known.rate !== this.resolveSpeechRate({ settings });
      if (known && !speedChanged) return false;
      const plan = this.buildCueSpeechPlan(cue, nextCue, settings, {
        videoNow: Number(video?.currentTime) || 0,
        videoRate: Number(video?.playbackRate) || 1,
        fromNow: false,
      });
      if (!plan) return false;
      plans?.set(cueKey, plan);
      const key = [
        provider,
        settings.targetLanguage || "en",
        settings.standardVoice || "",
        plan.rate.toFixed(3),
        plan.text,
      ].join("\u0001");
      const seen = session?.prefetchedTts || (session ? (session.prefetchedTts = new Set()) : null);
      if (seen?.has(key)) return false;
      seen?.add(key);
      const pending = window.LumeoTTS?.prefetch?.(plan.text, settings.targetLanguage || "en", {
        provider,
        rate: plan.rate,
        googleCloudKey: settings.googleCloudKey,
        openaiKey: settings.openaiKey,
        openaiVoice: settings.openaiVoice,
        customTtsBaseUrl: settings.customTtsBaseUrl,
          gatewayBaseUrl: settings.gatewayBaseUrl,
        customTtsVoiceId: settings.customTtsVoiceId,
        customTtsApiKey: settings.customTtsApiKey,
        customTtsModelId: settings.customTtsModelId,
        voiceName: settings.standardVoice,
      });
      Promise.resolve(pending).catch(() => {});
      return true;
    },

    // Speak the line that is due. Runs on every tick; the cue is looked up a
    // little ahead of the video (the voice's measured start latency) so the
    // sound lands on the cue boundary instead of after it.
    speakDueCue({ pipeline, video, settings = {}, session, ctx } = {}) {
      const provider = settings.captionTtsProvider;
      if (!provider || provider === "off" || !pipeline || !session) return false;
      const mediaNow = Number(video?.currentTime) || 0;
      const videoRate = Number(video?.playbackRate) || 1;
      const leadSeconds = this.speechLeadSeconds(settings);
      const due = pipeline.cueAt(mediaNow + leadSeconds * videoRate);
      const cue = due?.cue;
      // Untranslated and failed-translation lines hold source-language text,
      // which the target-language voice would mispronounce. They are retried
      // on the next tick, so a late translation is still spoken.
      const text = String(cue?.translated || "").trim();
      if (!cue || !text || cue.__fallback) return false;
      const key = this.cueSpeechKey(cue, text);
      if (key === session.lastSpokenKey) return false;
      session.lastSpokenKey = key;

      const nextCue = pipeline.cues?.[due.index + 1];
      const planOptions = () => ({
        videoNow: Number(video?.currentTime) || 0,
        videoRate: Number(video?.playbackRate) || 1,
        leadSeconds,
      });
      const plan = this.buildCueSpeechPlan(cue, nextCue, settings, planOptions());
      if (!plan) return false;
      const manual = this.isManualSpeed(settings);
      const tooLate = (livePlan) => this.isCueStale(Number(video?.currentTime) || 0, cue, 0.25, nextCue)
        || (!manual && this.cannotFitLateCue(livePlan));
      if (tooLate(plan)) return false;

      const prefetchedPlan = session.prefetchedTtsPlans?.get(key);
      const { rate, reusePrefetched } = this.selectCuePlaybackPlan({ plan, prefetchedPlan, provider, manual });
      const voiceKey = this.speechVoiceKey(settings);

      pipeline.speakCue(cue, {
        provider,
        targetLanguage: settings.targetLanguage || "en",
        googleCloudKey: settings.googleCloudKey,
        openaiKey: settings.openaiKey,
        openaiVoice: settings.openaiVoice,
        customTtsBaseUrl: settings.customTtsBaseUrl,
          gatewayBaseUrl: settings.gatewayBaseUrl,
        customTtsVoiceId: settings.customTtsVoiceId,
        customTtsApiKey: settings.customTtsApiKey,
        customTtsModelId: settings.customTtsModelId,
        voiceName: settings.standardVoice,
        rate,
        // If the line waited behind the previous one, refit it to the time
        // that is left when the queue actually starts it.
        getRate: reusePrefetched
          ? undefined
          : () => this.buildCueSpeechPlan(cue, nextCue, settings, planOptions())?.rate,
        // Network clips report their real length, so the player can fit them
        // to the slot exactly instead of relying on the estimate above.
        getSlotSeconds: manual
          ? undefined
          : () => this.buildCueSpeechPlan(cue, nextCue, settings, { ...planOptions(), leadSeconds: 0 })?.remainingSeconds,
        speechUnits: plan.units,
        paceKey: voiceKey,
        latencyKey: voiceKey,
        volume: Math.min((settings.voiceVolume ?? 100) / 100, 1),
        isStale: () => tooLate(this.buildCueSpeechPlan(cue, nextCue, settings, planOptions()) || plan),
        onSkip: () => ctx?.showToast?.("⚠️ 朗读跟不上视频速度，已跳过最早的一句。", 3500),
        onFailover: () => {
          ctx?.showToast?.("⚠️ 语音服务出错，已临时改用浏览器朗读。", 5000);
        },
      }).then((ok) => {
        if (ok && session.lastSpokenKey === key) session.finishedSpeechKey = key;
      }).catch(() => { });
      return true;
    },

    updateCaptionProgress(progress = {}, ctx) {
      const completed = Number(progress.completed || 0);
      const total = Number(progress.total || 0);
      const suffix = total ? ` ${completed}/${total}` : "";
      let status;
      if (progress.phase === "cached") status = `字幕缓存${suffix}`;
      else if (progress.phase === "native") status = `原生字幕${suffix}`;
      else if (progress.phase === "translated") status = `已翻译字幕${suffix}`;
      else status = `正在翻译字幕${suffix}`;
      ctx.setStatusText(status);
      ctx.setTargetText(status);
      ctx.onStateChange({ running: true, paused: false, status });
    },

    async start(ctx) {
      const video = ctx.getVideo();
      if (!video) return { ok: false, error: "这个页面上没有视频。" };

      ctx.buildOverlay();
      ctx.setStatusText("正在加载字幕");
      ctx.setOverlayState("connecting");
      ctx.applyTierToolbar();
      ctx.applySourceVisibility();
      ctx.onStateChange({ running: true, paused: false, status: "正在加载字幕" });

      const token = ctx.getPageToken();
      const missingDeps = this.missingCaptionDependencies();
      if (missingDeps.length) {
        return {
          ok: false,
          error: `字幕功能依赖未加载：${missingDeps.join(", ")}。请重新加载扩展并刷新此标签页。`,
        };
      }

      const pipeline = window.LumeoCaptionPipeline.create();
      ctx.setActivePipeline?.(pipeline);
      const settings = ctx.getSettings();

      let result;
      try {
        result = await pipeline.start({
          targetLanguage: settings.targetLanguage || "en",
          targetLanguageName: ctx.getLangName(settings.targetLanguage) || settings.targetLanguage || "English",
          translateProvider: settings.translateProvider || "google-free",
          openaiKey: settings.openaiKey,
          openaiModel: settings.openaiModel,
          geminiKey: settings.geminiKey,
          geminiModel: settings.geminiModel,
          openRouterKey: settings.openRouterKey,
          openRouterModel: settings.openRouterModel,
          groqApiKey: settings.groqApiKey,
          groqModel: settings.groqModel,
          googleCloudKey: settings.googleCloudKey,
          libreTranslateUrl: settings.libreTranslateUrl,
          libreTranslateKey: settings.libreTranslateKey,
          customProxyBaseUrl: settings.customProxyBaseUrl,
          customProxyApiKey: settings.customProxyApiKey,
          customProxyModelId: settings.customProxyModelId,
          gatewayBaseUrl: settings.gatewayBaseUrl,
          secondaryLanguage: settings.secondaryLanguage || "original",
          context: settings.translationContext,
          currentTime: video?.currentTime || 0,
          onProgress: (p) => this.updateCaptionProgress(p, ctx),
          onFailover: ({ from, to }) => {
            const label = from === "custom-gateway" ? "自定义 AI 网关" : (from ? from.charAt(0).toUpperCase() + from.slice(1) : "AI 翻译");
            ctx.showToast(`⚠️ ${label} 出错或额度用尽，已临时切换到 Google 免费翻译。`, 6000);
          },
          onPartialFailure: ({ failed, total }) => {
            // Forward lines self-heal in the background within a minute;
            // lines already played need Stop then Start to fix.
            ctx.showToast(`⚠️ ${failed}/${total} 行触及免费翻译限额，仅显示原文。后续行会自动重试；若需修正前面这些行，请停止后重新开始。`, 7000);
          },
        });
      } catch (err) {
        ctx.setActivePipeline?.(null);
        if (token !== ctx.getPageToken()) {
          pipeline.stop();
          return { ok: false, error: "在字幕加载完成前已取消。" };
        }
        // Loud failure: keep the overlay with an error state instead of
        // removing it silently — the translating phase must never stall mute.
        const message = err?.message || String(err);
        ctx.setStatusText("字幕生成失败");
        ctx.setOverlayState("error");
        ctx.setTargetText(`Could not translate captions: ${message}`);
        ctx.showToast(`Caption failed: ${message} — press Stop then Start to retry.`, 8000);
        ctx.onStateChange({ running: false, paused: false, status: "字幕出错", errorMessage: message });
        return { ok: false, error: message };
      } finally {
        ctx.setActivePipeline?.(null);
      }

      if (token !== ctx.getPageToken()) {
        pipeline.stop();
        return { ok: false, error: "在字幕加载完成前已取消。" };
      }

      if (!result?.ok) {
        // The pipeline's diagnostics describe what it found; the shared
        // object carries them into the fallback so the choice panel can
        // name the platform and the reason.
        const diagnostics = result?.diagnostics || ctx.getDiagnostics?.() || {};
        if (ctx.getDiagnostics && result?.diagnostics) {
          Object.assign(ctx.getDiagnostics(), result.diagnostics);
        }
        return this.startCaptionDomFallback(
          video,
          token,
          pipeline,
          result?.error || "无法加载字幕。",
          diagnostics,
          ctx
        );
      }

      const session = {
        token,
        type: "caption",
        pipeline,
        captionTimer: null,
        lastCueIndex: -1,
        kymaKey: null,
        stream: null,
        pc: null,
        dc: null,
      };
      ctx.onSessionCreated(session);
      ctx.setCurrentTexts("", "");

      ctx.setStatusText(window.LumeoCaptionPipeline.describeCaptionQuality?.(result.meta) || (result.meta?.nativeTarget ? "原生字幕" : "免费字幕"));
      ctx.setOverlayState("live");
      ctx.getTranscriptController()?.renderCaptionTranscript(result.cues || pipeline.cues || []);
      ctx.applyTierToolbar();
      ctx.onStateChange({ running: true, paused: false, status: "Captioning" });

      const elements = ctx.getElements();

      const tick = () => {
        const currentSession = ctx.getSession();
        if (currentSession?.type !== "caption" || currentSession.token !== token) return;
        if (video.paused) return;
        const liveSettings = ctx.getSettings() || settings;
        const orchestrator = window.LumeoCaptionOrchestrator;
        const mediaNow = Number(video?.currentTime) || 0;
        const current = pipeline.cueAt(mediaNow);

        // While the current line is on screen, synthesize the next one or two
        // lines. Network TTS then starts on the cue boundary instead of after a
        // round-trip, which is what made the voice trail the subtitle.
        if (current.cue) {
          for (let offset = 1; offset <= 2; offset += 1) {
            const upcoming = pipeline.cues?.[current.index + offset];
            if (!upcoming) break;
            if (Number(upcoming.start) - mediaNow > 14) break;
            orchestrator.prefetchCueSpeech(
              upcoming,
              pipeline.cues?.[current.index + offset + 1],
              liveSettings,
              video,
              ctx,
              currentSession,
            );
          }
        }

        orchestrator.speakDueCue({ pipeline, video, settings: liveSettings, session: currentSession, ctx });

        // Keyed on the text as well as the index: a translation that lands
        // while its line is already on screen must replace the source text.
        const displayKey = current.cue
          ? `${current.index}\u0001${current.cue.translated || ""}`
          : "";
        if (displayKey === currentSession.lastCueKey) return;
        currentSession.lastCueKey = displayKey;
        currentSession.lastCueIndex = current.index;

        if (!current.cue) {
          ctx.setCurrentTexts("", "");
          ctx.setTargetCue(null);
          if (elements.source) elements.source.textContent = "";
          ctx.getTranscriptController()?.updateCaptionTranscriptHighlight(-1);
          return;
        }

        const sourceText = current.cue.text;
        const targetText = current.cue.translated || current.cue.text;
        ctx.setCurrentTexts(sourceText, targetText);
        ctx.setTargetCue(current.cue);

        if (elements.source && liveSettings.showSource) {
          elements.source.textContent = sourceText.slice(-260);
        }
        ctx.getTranscriptController()?.updateCaptionTranscriptHighlight(current.index);
      };

      session.captionTimer = setInterval(tick, CAPTION_TICK_MS);
      tick();

      const resetSpeech = () => {
        window.LumeoTTS?.stop?.();
        const currentSession = ctx.getSession();
        if (currentSession?.token !== token) return;
        // A line that was cut off may be spoken again; one that already
        // finished must not repeat.
        if (currentSession.lastSpokenKey !== currentSession.finishedSpeechKey) {
          currentSession.lastSpokenKey = null;
        }
      };
      ctx.setYTPauseHandler(() => {
        resetSpeech();
        ctx.setStatusText("已暂停");
        ctx.setOverlayState("paused");
        ctx.onStateChange({ paused: true, status: "已暂停" });
      });
      ctx.setYTPlayHandler(() => {
        ctx.setStatusText("生成字幕中");
        ctx.setOverlayState("live");
        ctx.onStateChange({ paused: false, status: "Captioning" });
      });
      // Without this the voice keeps reading the old position after a seek
      // and every line queued behind it starts late.
      ctx.setYTSeekHandler?.(() => {
        window.LumeoTTS?.stop?.();
        const currentSession = ctx.getSession();
        if (currentSession?.token !== token) return;
        currentSession.lastSpokenKey = null;
        currentSession.finishedSpeechKey = null;
      });
      return { ok: true };
    }
  };
})();
