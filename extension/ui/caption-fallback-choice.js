(() => {
  "use strict";

  if (window.LumeoCaptionFallbackChoice?.__loaded) return;

  function fallbackTitle(diagnostics = {}) {
    // The platform is named in the title, so a Bilibili page must not claim
    // the subtitles are missing from YouTube.
    const platform = diagnostics.platform === "bilibili" ? "B站" : "YouTube";
    if (diagnostics.reason === "no-subtitle-track") return `这个视频没有字幕轨`;
    if (diagnostics.reason === "no-target-language") return "没有匹配语言的字幕";
    if (diagnostics.reason === "timedtext-empty-body") return `${platform} 返回了空字幕`;
    return `没有找到 ${platform} 字幕`;
  }

  function createButton(doc, className, text, onClick) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.addEventListener("click", (event) => {
      if (event.isTrusted) onClick();
    });
    return button;
  }

  function createTrackInfo(doc, tracks = []) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    const trackInfo = doc.createElement("div");
    trackInfo.className = "ec-choice-tracks";
    const head = doc.createElement("strong");
    head.textContent = `检测到的字幕轨（${tracks.length}）`;
    trackInfo.appendChild(head);
    const list = doc.createElement("ul");
    for (const track of tracks.slice(0, 12)) {
      const item = doc.createElement("li");
      const tag = track.kind === "asr" ? " · 自动" : "";
      item.textContent = `${track.languageCode}${tag}${track.name ? ` — ${track.name}` : ""}`;
      list.appendChild(item);
    }
    trackInfo.appendChild(list);
    return trackInfo;
  }

  function create(options = {}) {
    const doc = options.document || document;
    const diagnostics = options.diagnostics || {};
    const wrap = doc.createElement("div");
    wrap.className = "ec-choice";

    const title = doc.createElement("strong");
    title.textContent = fallbackTitle(diagnostics);

    const copy = doc.createElement("small");
    copy.textContent = options.reason || "这个视频没有提供可读取的字幕轨道。";

    const trackInfo = createTrackInfo(doc, diagnostics.tracks);
    const actions = doc.createElement("div");
    actions.className = "ec-choice-actions";

    if (options.onChromeLiveCaption && globalThis.LumeoBrowserApi?.supportsChromeLiveCaption()) {
      actions.append(
        createButton(doc, "ec-choice-btn ec-choice-btn-accent", "Chrome 实时字幕（0 费用 · 免费）", () => options.onChromeLiveCaption?.())
      );
    }
    if (options.onGemini) {
      actions.append(
        createButton(doc, "ec-choice-btn", "试用 Gemini AI 语音识别（免费额度）", () => options.onGemini?.())
      );
    }
    if (options.onGroq) {
      actions.append(
        createButton(doc, "ec-choice-btn", "试用 Groq Whisper", () => options.onGroq?.())
      );
    }
    if (options.onOpenAI) {
      actions.append(
        createButton(doc, "ec-choice-btn", "试用 OpenAI Whisper", () => options.onOpenAI?.())
      );
    }
    if (options.onSoniox) {
      actions.append(
        createButton(doc, "ec-choice-btn", "试用 Soniox 语音识别", () => options.onSoniox?.())
      );
    }
    if (options.onStandard) {
      // When the video provably has no subtitle track, the standard dub is
      // the only route that works, so it leads and is styled as the way out.
      // Otherwise it is one option among several.
      const isOnlyRoute = diagnostics.reason === "no-subtitle-track";
      actions.append(
        createButton(
          doc,
          isOnlyRoute ? "ec-choice-btn ec-choice-btn-accent" : "ec-choice-btn",
          isOnlyRoute ? "用标准配音（语音识别，无需字幕）" : "切换到标准配音",
          () => options.onStandard?.()
        )
      );
    }
    actions.append(
      createButton(doc, "ec-choice-btn ec-choice-btn-muted", "重新获取字幕", () => options.onRetry?.()),
      createButton(doc, "ec-choice-btn ec-choice-btn-muted", "取消", () => options.onCancel?.()),
    );

    wrap.append(title, copy);
    if (trackInfo) wrap.append(trackInfo);
    wrap.append(actions);
    return wrap;
  }

  window.LumeoCaptionFallbackChoice = {
    __loaded: true,
    fallbackTitle,
    create,
  };
})();
