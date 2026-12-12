(() => {
  "use strict";

  if (window.LumeoOverlay?.__loaded) return;

  const DEFAULT_LAYOUT = Object.freeze({ left: null, top: null, width: 320, height: null, sideCollapsed: false });

  function createOverlayController(options = {}) {
    const doc = options.document || document;
    const win = options.window || window;
    const storage = options.localStorage || win.localStorage;
    const fallbackLayoutKey = "lumeoOverlayLayout";
    const layoutKeyOption = options.layoutKey || fallbackLayoutKey;
    const languages = options.languages || [];
    // The site the page belongs to. The panel's own button lives in the
    // YouTube player's controls, so on any other site there has to be
    // another way in.
    const platform = options.platform || "youtube";

    function currentLayoutKey() {
      const key = typeof layoutKeyOption === "function" ? layoutKeyOption() : layoutKeyOption;
      return typeof key === "string" && key ? key : fallbackLayoutKey;
    }

    let root = null;
    let elements = {};
    let layout = loadLayout();

    // Start observing YouTube player controls immediately on controller creation
    setTimeout(() => {
      try { bindYouTubeObserver(); } catch {}
    }, 0);

    function loadLayout() {
      const layoutKey = currentLayoutKey();
      try {
        const stored = storage.getItem(layoutKey) || (layoutKey !== fallbackLayoutKey ? storage.getItem(fallbackLayoutKey) : null);
        const parsed = JSON.parse(stored || "{}");
        const hasPlayer = typeof doc !== "undefined" && Boolean(doc.querySelector("#movie_player, .html5-video-player"));
        if (hasPlayer && !parsed.customPosition) {
          delete parsed.left;
          delete parsed.top;
        }
        const next = { ...DEFAULT_LAYOUT, ...parsed };
        if (options.collapsedOnStart) next.sideCollapsed = true;
        return next;
      } catch {
        return { ...DEFAULT_LAYOUT };
      }
    }

    function saveLayout() {
      try { storage.setItem(currentLayoutKey(), JSON.stringify(layout)); } catch {}
    }

    function refreshLayoutKey() {
      layout = loadLayout();
      applyLayout();
    }

    let ytButton = null;
    let ytObserver = null;
    let ytPollTimer = null;
    let isTranslating = false;
    let isLoading = false;
    let currentStatusText = "";

    // Subtitle visual state variables
    let currentFontSize = 22;
    let currentBgOpacity = 75;
    let currentShadowStyle = "drop-shadow";
    let currentSubtitleOrder = "translation-top";
    let currentSecondaryLanguage = "original";
    let currentOriginalVolume = 18;
    let currentVoiceVolume = 100;

    function triggerButtonClick(e) {
      if (e) {
        if (e.__lumeoHandled) return;
        e.__lumeoHandled = true;
        try { e.stopPropagation(); } catch {}
        try { e.preventDefault(); } catch {}
      }
      if (typeof options.onButtonClick === "function") {
        options.onButtonClick();
      } else {
        toggleSideCollapsed();
      }
    }

    function ensureYouTubeControlButton() {
      if (typeof doc === "undefined" || !doc.querySelector) return null;
      const rightControls = doc.querySelector(
        "#movie_player .ytp-chrome-bottom .ytp-right-controls, " +
        "#movie_player .ytp-right-controls, " +
        ".html5-video-player .ytp-right-controls, " +
        ".ytp-chrome-controls .ytp-right-controls, " +
        ".ytp-right-controls"
      );
      if (!rightControls) return null;

      let btn = rightControls.querySelector(".ytp-lumeo-button");
      if (!btn) {
        btn = doc.createElement("button");
        btn.className = "ytp-button ytp-lumeo-button";
        btn.type = "button";
        btn.setAttribute("aria-label", "Lumeo 字幕与 AI 配音");
        btn.innerHTML = `
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
            <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="1.8" fill="none" />
            <path d="M6 9h5M6 13h12M13 9h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            <circle class="ytp-lumeo-dot" cx="18" cy="6" r="2" fill="#94a3b8" />
          </svg>
        `;

        const settingsBtn = rightControls.querySelector(".ytp-settings-button");
        try {
          if (settingsBtn && settingsBtn.parentNode === rightControls) {
            rightControls.insertBefore(btn, settingsBtn);
          } else if (settingsBtn && settingsBtn.parentNode) {
            settingsBtn.parentNode.insertBefore(btn, settingsBtn);
          } else {
            rightControls.appendChild(btn);
          }
        } catch {
          try {
            rightControls.appendChild(btn);
          } catch {}
        }
      }

      if (btn && !btn.dataset.lumeoBound) {
        btn.dataset.lumeoBound = "true";
        btn.addEventListener("click", triggerButtonClick);
        btn.addEventListener("mousedown", (e) => {
          try { e.stopPropagation(); } catch {}
        });
      }

      ytButton = btn;
      updateYouTubeControlButton();
      return btn;
    }

    function updateYouTubeControlButton() {
      if (!ytButton) return;
      const isOpen = Boolean(root && !layout.sideCollapsed);
      ytButton.classList.toggle("ytp-lumeo-active", isOpen);
      ytButton.classList.toggle("is-translating", isTranslating);
      ytButton.setAttribute("aria-pressed", String(isOpen));
      if (isTranslating) {
        ytButton.title = isOpen
          ? "最小化 Lumeo（翻译中）- Esc"
          : "Lumeo（翻译中）- Alt+L";
      } else {
        ytButton.title = isOpen
          ? "最小化 Lumeo - Esc"
          : "Lumeo — AI 字幕与配音 (Alt+L)";
      }
    }

    function bindYouTubeObserver() {
      if (typeof MutationObserver === "undefined") return;
      const target = doc.body || doc.documentElement;
      if (!target) return;
      if (!doc.__lumeoBtnDelegated) {
        doc.__lumeoBtnDelegated = true;
        doc.addEventListener("click", (e) => {
          const lBtn = e.target?.closest?.(".ytp-lumeo-button");
          if (lBtn) {
            triggerButtonClick(e);
          }
        }, true);
        doc.addEventListener("mousedown", (e) => {
          const lBtn = e.target?.closest?.(".ytp-lumeo-button");
          if (lBtn) {
            try { e.stopPropagation(); } catch {}
          }
        }, true);
      }
      if (ytObserver) ytObserver.disconnect();
      ytObserver = new MutationObserver(() => {
        ensureYouTubeControlButton();
      });
      try {
        ytObserver.observe(target, { childList: true, subtree: true });
      } catch {}
      ensureYouTubeControlButton();
      if (!ytPollTimer && typeof win.setInterval === "function") {
        ytPollTimer = win.setInterval(ensureYouTubeControlButton, 1000);
      }
    }

    function clampLayout() {
      const maxW = Math.max(280, win.innerWidth - 24);
      const w = Math.min(Math.max(layout.width || 320, 260), maxW);
      if (layout.left !== null && layout.top !== null) {
        const left = Math.min(Math.max(layout.left, 8), win.innerWidth - w - 8);
        const top = Math.min(Math.max(layout.top, 8), win.innerHeight - 44);
        layout = { ...layout, left, top, width: w };
      } else {
        layout = { ...layout, width: w };
      }
    }

    function applyLayout() {
      if (!root) return;
      const moviePlayer = typeof doc !== "undefined" ? doc.querySelector("#movie_player, .html5-video-player") : null;
      const inPlayer = Boolean(moviePlayer && (root.parentElement === moviePlayer || moviePlayer.contains(root)));

      if (inPlayer) {
        if (layout.customPosition && typeof layout.left === "number" && typeof layout.top === "number") {
          root.style.position = "absolute";
          root.style.left = `${layout.left}px`;
          root.style.top = `${layout.top}px`;
          root.style.right = "auto";
          root.style.bottom = "auto";
        } else {
          root.style.position = "absolute";
          root.style.bottom = "56px";
          root.style.top = "auto";
          root.style.left = "auto";
          let rightPx = 12;
          if (ytButton && moviePlayer) {
            try {
              const playerRect = moviePlayer.getBoundingClientRect();
              const btnRect = ytButton.getBoundingClientRect();
              if (playerRect.width > 0 && btnRect.right > 0) {
                rightPx = Math.max(12, Math.round(playerRect.right - btnRect.right - 6));
              }
            } catch {}
          }
          root.style.right = rightPx + "px";
        }
        root.style.width = layout.sideCollapsed ? "auto" : (layout.width || 320) + "px";
        root.style.height = "auto";
      } else {
        clampLayout();
        if (layout.left !== null && layout.top !== null) {
          root.style.left = layout.left + "px";
          root.style.top = layout.top + "px";
          root.style.width = layout.sideCollapsed ? "auto" : (layout.width || 320) + "px";
          root.style.height = "auto";
          root.style.right = "auto";
          root.style.bottom = "auto";
          root.style.position = "fixed";
        } else {
          root.style.position = "fixed";
          root.style.right = "12px";
          root.style.bottom = "56px";
          root.style.left = "auto";
          root.style.top = "auto";
          root.style.width = layout.sideCollapsed ? "auto" : (layout.width || 320) + "px";
          root.style.height = "auto";
        }
      }
      root.classList.toggle("is-side-collapsed", !!layout.sideCollapsed);
      root.classList.toggle("is-compact", false);
      if (elements.hideBtn) {
        elements.hideBtn.title = layout.sideCollapsed ? "打开 Lumeo (Esc)" : "收起 Lumeo (Esc)";
      }
      updateYouTubeControlButton();
    }

    const SUBMENUS = {
      tier: {
        title: "模式",
        getItems: () => [
          { id: "caption", label: "免费字幕（仅字幕）" },
          { id: "standard", label: "标准配音（约 5 秒延迟）" },
          { id: "realtime", label: "实时配音（小于 1 秒延迟）" },
        ],
        getValue: () => elements.tierSelect?.value || "caption",
        onSelect: (val) => {
          if (elements.tierSelect) {
            elements.tierSelect.value = val;
            elements.tierSelect.dispatchEvent(new win.Event("change", { bubbles: true }));
          }
          try { chrome.storage?.local?.set({ tier: val }); } catch {}
          if (typeof options.onTierChange === "function") {
            try { options.onTierChange(val); } catch {}
          }
          updateMenuLabels();
        },
      },
      subtitles: {
        title: "字幕",
        getItems: () => [
          { id: "stacked", label: "双语（原文 + 译文）" },
          { id: "translated-only", label: "仅译文" },
          { id: "source-only", label: "仅原文" },
        ],
        getValue: () => elements.layoutPreset?.value || "stacked",
        onSelect: (val) => {
          if (elements.layoutPreset) {
            elements.layoutPreset.value = val;
            elements.layoutPreset.dispatchEvent(new win.Event("change", { bubbles: true }));
          }
          const isTranslatedOnly = val === "translated-only";
          const isSourceOnly = val === "source-only";
          try {
            chrome.storage?.local?.set({
              layoutPreset: val,
              showSource: !isTranslatedOnly,
              showSourceSub: !isTranslatedOnly,
              showTranslatedSub: !isSourceOnly,
            });
          } catch {}
          if (typeof options.onLayoutChange === "function") {
            try { options.onLayoutChange(val); } catch {}
          }
          updateMenuLabels();
        },
      },
      language: {
        title: "目标语言",
        getItems: () => {
          if (languages && languages.length > 0) {
            return languages.map(([code, name]) => ({ id: code, label: name }));
          }
          // The shared table is the fallback: the settings page offers more
          // languages than the short list below.
          const shared = globalThis.LumeoLanguages?.LANGUAGES;
          if (shared && shared.length) {
            return shared.map(([code, name]) => ({ id: code, label: name }));
          }
          return [
            { id: "vi", label: "越南语 (Tiếng Việt)" },
            { id: "en", label: "英语 (English)" },
            { id: "ja", label: "日语 (日本語)" },
            { id: "ko", label: "한국어" },
            { id: "zh", label: "中文 (中文)" },
            { id: "fr", label: "Français" },
            { id: "es", label: "Español" },
            { id: "de", label: "Deutsch" },
          ];        },
        getValue: () => elements.langSelect?.value || "en",
        onSelect: (val) => {
          if (elements.langSelect) {
            elements.langSelect.value = val;
            elements.langSelect.dispatchEvent(new win.Event("change", { bubbles: true }));
          }
          try { chrome.storage?.local?.set({ targetLanguage: val }); } catch {}
          if (typeof options.onLanguageChange === "function") {
            try { options.onLanguageChange(val); } catch {}
          }
          updateMenuLabels();
        },
      },
      voice: {
        title: "AI 音色",
        getItems: () => {
          const opts = Array.from(elements.voiceSelect?.options || []);
          if (opts.length > 0) {
            return opts.map((o) => ({ id: o.value, label: o.textContent }));
          }
          return [
            { id: "auto", label: "自动（推荐）" },
            { id: "off", label: "关闭 / 静音" },
          ];
        },
        getValue: () => elements.voiceSelect?.value || "auto",
        onSelect: (val) => {
          if (elements.voiceSelect) {
            elements.voiceSelect.value = val;
            elements.voiceSelect.dispatchEvent(new win.Event("change", { bubbles: true }));
          }
          try { chrome.storage?.local?.set({ voice: val, standardVoice: val }); } catch {}
          if (typeof options.onVoiceChange === "function") {
            try { options.onVoiceChange(val); } catch {}
          }
          updateMenuLabels();
        },
      },
      fontsize: {
        title: "字号",
        getItems: () => [
          { id: "14", label: "50%" },
          { id: "18", label: "75%" },
          { id: "22", label: "100%" },
          { id: "28", label: "125%" },
          { id: "34", label: "150%" },
          { id: "42", label: "200%" },
        ],
        getValue: () => String(currentFontSize),
        onSelect: (val) => {
          currentFontSize = Number(val);
          if (elements.fontVal) elements.fontVal.textContent = `${val}px`;
          if (elements.styleSize) {
            elements.styleSize.value = val;
            elements.styleSize.dispatchEvent(new win.Event("input", { bubbles: true }));
          }
          try { chrome.storage?.local?.set({ fontSize: Number(val) }); } catch {}
          if (typeof options.onFontSizeChange === "function") {
            try { options.onFontSizeChange(Number(val)); } catch {}
          }
          applyLiveCaptionStyle();
          updateMenuLabels();
        },
      },
      opacity: {
        title: "背景不透明度",
        getItems: () => [
          { id: "0", label: "0%" },
          { id: "25", label: "25%" },
          { id: "50", label: "50%" },
          { id: "75", label: "75%" },
          { id: "100", label: "100%" },
        ],
        getValue: () => String(currentBgOpacity),
        onSelect: (val) => {
          currentBgOpacity = Number(val);
          try { chrome.storage?.local?.set({ subBackgroundOpacity: Number(val) }); } catch {}
          if (typeof options.onOpacityChange === "function") {
            try { options.onOpacityChange(Number(val)); } catch {}
          }
          applyLiveCaptionStyle();
          updateMenuLabels();
        },
      },
      edge: {
        title: "文字描边样式",
        getItems: () => [
          { id: "none", label: "无" },
          { id: "drop-shadow", label: "投影" },
          { id: "raised", label: "凸起" },
          { id: "depressed", label: "凹陷" },
          { id: "outline", label: "均匀描边" },
        ],
        getValue: () => currentShadowStyle,
        onSelect: (val) => {
          currentShadowStyle = val;
          try { chrome.storage?.local?.set({ subShadowStyle: val }); } catch {}
          if (typeof options.onShadowStyleChange === "function") {
            try { options.onShadowStyleChange(val); } catch {}
          }
          applyLiveCaptionStyle();
          updateMenuLabels();
        },
      },
      order: {
        title: "字幕顺序",
        getItems: () => [
          { id: "translation-top", label: "译文在上" },
          { id: "source-top", label: "原文在上" },
        ],
        getValue: () => elements.subtitleOrder?.value || currentSubtitleOrder,
        onSelect: (val) => {
          currentSubtitleOrder = val;
          if (elements.subtitleOrder) {
            elements.subtitleOrder.value = val;
            elements.subtitleOrder.dispatchEvent(new win.Event("change", { bubbles: true }));
          }
          try { chrome.storage?.local?.set({ subtitleOrder: val }); } catch {}
          if (typeof options.onSubtitleOrderChange === "function") {
            try { options.onSubtitleOrderChange(val); } catch {}
          }
          updateMenuLabels();
        },
      },
      secondarylanguage: {
        title: "第二字幕语言",
        getItems: () => [
          { id: "original", label: "原始音频（自动）" },
          ...languages.map(([code, name]) => ({ id: code, label: name })),
        ],
        getValue: () => currentSecondaryLanguage || "original",
        onSelect: (val) => {
          currentSecondaryLanguage = val;
          try { chrome.storage?.local?.set({ secondaryLanguage: val }); } catch {}
          if (typeof options.onSecondaryLanguageChange === "function") {
            try { options.onSecondaryLanguageChange(val); } catch {}
          }
          updateMenuLabels();
        },
      },
      originalvolume: {
        title: "原声音量",
        getItems: () => [
          { id: "0", label: "0%（静音）" },
          { id: "10", label: "10%" },
          { id: "18", label: "18%（推荐）" },
          { id: "30", label: "30%" },
          { id: "50", label: "50%" },
          { id: "75", label: "75%" },
          { id: "100", label: "100%（全音量）" },
        ],
        getValue: () => String(currentOriginalVolume),
        onSelect: (val) => {
          currentOriginalVolume = Number(val);
          try {
            chrome.storage?.local?.set({
              originalVolume: currentOriginalVolume,
              muteOriginal: currentOriginalVolume === 0,
            });
          } catch {}
          if (typeof options.onOriginalVolumeChange === "function") {
            try { options.onOriginalVolumeChange(currentOriginalVolume); } catch {}
          }
          updateMenuLabels();
        },
      },
      voicevolume: {
        title: "配音音量",
        getItems: () => [
          { id: "50", label: "50%" },
          { id: "75", label: "75%" },
          { id: "100", label: "100%（默认）" },
          { id: "125", label: "125%（增强）" },
          { id: "150", label: "150%（最大）" },
        ],
        getValue: () => String(currentVoiceVolume),
        onSelect: (val) => {
          currentVoiceVolume = Number(val);
          try {
            chrome.storage?.local?.set({ voiceVolume: currentVoiceVolume });
          } catch {}
          if (typeof options.onVoiceVolumeChange === "function") {
            try { options.onVoiceVolumeChange(currentVoiceVolume); } catch {}
          }
          updateMenuLabels();
        },
      },
    };

    function openSubmenu(subKey) {
      const sub = SUBMENUS[subKey];
      if (!sub || !elements.subContainer) return;

      const items = sub.getItems();
      const currentVal = sub.getValue();

      elements.subContainer.replaceChildren();
      for (const item of items) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "ytp-lumeo-sub-item" + (String(item.id) === String(currentVal) ? " is-selected" : "");
        btn.setAttribute("data-sub-id", item.id);
        const check = doc.createElement("span");
        check.className = "ytp-lumeo-sub-check";
        check.textContent = "✓";
        const label = doc.createElement("span");
        label.className = "ytp-lumeo-sub-label";
        label.textContent = String(item.label ?? "");
        btn.replaceChildren(check, label);
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          sub.onSelect(item.id);
          closeSubmenu();
        });
        elements.subContainer.appendChild(btn);
      }

      if (elements.backTitle) elements.backTitle.textContent = sub.title;
      if (elements.backBtn) elements.backBtn.style.display = "inline-flex";
      if (elements.brand) elements.brand.style.display = "none";
      if (elements.rootView) elements.rootView.style.display = "none";
      elements.subContainer.style.display = "flex";
      elements.subContainer.scrollTop = 0;
    }

    function closeSubmenu() {
      if (elements.subContainer) elements.subContainer.style.display = "none";
      if (elements.rootView) elements.rootView.style.display = "block";
      if (elements.backBtn) elements.backBtn.style.display = "none";
      if (elements.brand) elements.brand.style.display = "flex";
    }

    function applyLiveCaptionStyle() {
      const player = typeof doc !== "undefined" ? doc.querySelector("#movie_player, .html5-video-player") : null;
      const sub = player ? player.querySelector(".lumeo-video-sub") : (typeof doc !== "undefined" ? doc.querySelector(".lumeo-video-sub") : null);
      if (sub) {
        sub.style.setProperty("--lumeo-caption-font-size", `${currentFontSize}px`);
        const opac = Math.max(0, Math.min(1, currentBgOpacity / 100));
        sub.style.setProperty("--lumeo-sub-bg-opacity", String(opac));
        sub.classList.toggle("lumeo-sub-transparent", opac === 0);
        sub.classList.remove("lumeo-shadow-none", "lumeo-shadow-drop-shadow", "lumeo-shadow-raised", "lumeo-shadow-depressed", "lumeo-shadow-outline");
        sub.classList.add(`lumeo-shadow-${currentShadowStyle}`);
      }
    }

    function updateMenuLabels() {
      if (!root) return;
      const tierVal = elements.tierSelect?.value || "caption";
      const tierItem = SUBMENUS.tier.getItems().find((i) => i.id === tierVal);
      const tierLabelEl = root.querySelector('[data-val="tier"]');
      if (tierLabelEl) tierLabelEl.textContent = tierItem ? tierItem.label.split("（")[0] : tierVal;

      const subVal = elements.layoutPreset?.value || "stacked";
      const subItem = SUBMENUS.subtitles.getItems().find((i) => i.id === subVal);
      const subLabelEl = root.querySelector('[data-val="subtitles"]');
      if (subLabelEl) subLabelEl.textContent = subItem ? subItem.label.split("（")[0] : "双语";

      const langVal = elements.langSelect?.value || "en";
      const langItem = SUBMENUS.language.getItems().find((i) => i.id === langVal);
      const langLabelEl = root.querySelector('[data-val="language"]');
      if (langLabelEl) langLabelEl.textContent = langItem ? langItem.label.split("（")[0] : langVal;

      const secRowEl = root.querySelector('[data-lumeo-secondary-row]');
      if (secRowEl) {
        secRowEl.style.display = (subVal === "stacked") ? "flex" : "none";
      }
      const secVal = currentSecondaryLanguage || "original";
      const secItem = SUBMENUS.secondarylanguage.getItems().find((i) => i.id === secVal);
      const secLabelEl = root.querySelector('[data-val="secondarylanguage"]');
      if (secLabelEl) secLabelEl.textContent = secItem ? secItem.label.split("（")[0] : "原始音频";

      const voiceVal = elements.voiceSelect?.value || "auto";
      const voiceItem = SUBMENUS.voice.getItems().find((i) => i.id === voiceVal);
      const voiceLabelEl = root.querySelector('[data-val="voice"]');
      if (voiceLabelEl) voiceLabelEl.textContent = voiceItem ? voiceItem.label : voiceVal;

      const fontItem = SUBMENUS.fontsize.getItems().find((i) => String(i.id) === String(currentFontSize));
      const fontLabelEl = root.querySelector('[data-val="fontsize"]');
      if (fontLabelEl) fontLabelEl.textContent = fontItem ? fontItem.label : `${currentFontSize}px`;

      const opacItem = SUBMENUS.opacity.getItems().find((i) => String(i.id) === String(currentBgOpacity));
      const opacLabelEl = root.querySelector('[data-val="opacity"]');
      if (opacLabelEl) opacLabelEl.textContent = opacItem ? opacItem.label : `${currentBgOpacity}%`;

      const edgeItem = SUBMENUS.edge.getItems().find((i) => i.id === currentShadowStyle);
      const edgeLabelEl = root.querySelector('[data-val="edge"]');
      if (edgeLabelEl) edgeLabelEl.textContent = edgeItem ? edgeItem.label.split("（")[0] : currentShadowStyle;

      const orderVal = elements.subtitleOrder?.value || currentSubtitleOrder;
      const orderItem = SUBMENUS.order.getItems().find((i) => i.id === orderVal);
      const orderLabelEl = root.querySelector('[data-val="order"]');
      if (orderLabelEl) orderLabelEl.textContent = orderItem ? orderItem.label : orderVal;

      const origVolItem = SUBMENUS.originalvolume?.getItems().find((i) => String(i.id) === String(currentOriginalVolume));
      const origVolLabelEl = root.querySelector('[data-val="originalvolume"]');
      if (origVolLabelEl) origVolLabelEl.textContent = origVolItem ? origVolItem.label.split("（")[0] : `${currentOriginalVolume}%`;

      const voiceVolItem = SUBMENUS.voicevolume?.getItems().find((i) => String(i.id) === String(currentVoiceVolume));
      const voiceVolLabelEl = root.querySelector('[data-val="voicevolume"]');
      if (voiceVolLabelEl) voiceVolLabelEl.textContent = voiceVolItem ? voiceVolItem.label.split("（")[0] : `${currentVoiceVolume}%`;
    }

    /**
     * A button that opens the panel, for the sites whose player has no
     * place to put one.
     *
     * The panel's own button is part of the YouTube player's controls, so
     * on another site there would be no way in at all. This is a small
     * button in the corner of the screen that does the same thing.
     */
    function buildFloatingButton() {
      if (platform === "youtube") return null;
      if (root && root.querySelector(".ec-floating-launch")) {
        return root.querySelector(".ec-floating-launch");
      }
      const host = doc.body || doc.documentElement;
      if (!host) return null;
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "ec-floating-launch";
      button.title = "Lumeo 翻译";
      button.setAttribute("aria-label", "打开 Lumeo 翻译面板");
      button.innerHTML = `
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#ea580c"/>
          <path d="M7 13v-2M10 16V8M14 18V6M17 13v-2" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round"/>
        </svg>`;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        build();
        toggleSideCollapsed(false);
      });
      host.appendChild(button);
      return button;
    }

    function build() {
      if (root) return root;
      root = doc.createElement("aside");
      root.className = "ec-root ytp-lumeo-popover-host" + (layout.sideCollapsed ? " is-side-collapsed" : "");
      root.dataset.state = "ready";
      root.setAttribute("aria-keyshortcuts", "Escape ? h Control+Shift+L Meta+Shift+L");
      root.innerHTML = `
        <div class="ytp-lumeo-popover" role="dialog" aria-label="Lumeo 快捷设置">
          <div class="ytp-lumeo-header" data-ec-drag>
            <button class="ytp-lumeo-back-btn" type="button" data-lumeo-back aria-label="返回" title="返回" style="display: none;">
              <span class="ytp-lumeo-back-arrow">‹</span>
              <span data-lumeo-back-title>返回</span>
            </button>
            <div class="ytp-lumeo-brand" data-lumeo-brand>
              <span class="ytp-lumeo-logo-badge">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none">
                  <rect x="2" y="2" width="20" height="20" rx="5" fill="#ea580c"/>
                  <path d="M7 13v-2M10 16V8M14 18V6M17 13v-2" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round"/>
                </svg>
              </span>
              <span class="ytp-lumeo-title">Lumeo</span>
              <span class="ec-dot" data-ec-dot title="Lumeo：就绪"></span>
            </div>
            <div class="ytp-lumeo-header-actions">
              <button class="ytp-lumeo-icon-btn" type="button" data-lumeo-toggle-transcript aria-label="字幕文稿" title="交互式字幕文稿抽屉">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 14px; height: 14px;">
                  <path d="M4 6h16M4 12h16M4 18h10"/>
                </svg>
              </button>
              <button class="ytp-lumeo-icon-btn" type="button" data-ec-open-options aria-label="设置" title="完整设置与 API 密钥 ↗">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 14px; height: 14px;">
                  <circle cx="12" cy="12" r="3"/>
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1 2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
                </svg>
              </button>
              <button class="ytp-lumeo-icon-btn" type="button" data-ec-hide aria-keyshortcuts="Escape" aria-label="最小化" title="最小化 (Esc)">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 14px; height: 14px;">
                  <line x1="18" y1="6" x2="6" y2="18"></line>
                  <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
              </button>
            </div>
          </div>
          <div class="ytp-lumeo-body">
            <!-- Root View -->
            <div class="ytp-lumeo-root-view" data-lumeo-root-view>
              <div class="ytp-lumeo-row ytp-lumeo-session-row">
                <button type="button" class="ytp-lumeo-toggle-session-btn is-start" data-lumeo-toggle-session title="开始实时翻译" aria-label="开始翻译">
                  <span class="ytp-lumeo-session-icon">▶</span>
                  <span class="ytp-lumeo-session-text">开始翻译</span>
                </button>
                <div class="ytp-lumeo-status-badge" data-lumeo-status-badge style="display: none;"></div>
              </div>
              <div class="ytp-lumeo-caption-fallback" data-lumeo-caption-fallback hidden></div>

              <div class="ytp-lumeo-menu-list">
                <!-- Mode / tier -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="tier">
                  <span class="ytp-lumeo-item-label">模式</span>
                  <span class="ytp-lumeo-item-val" data-val="tier">免费字幕</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Subtitles / Display mode -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="subtitles">
                  <span class="ytp-lumeo-item-label">字幕</span>
                  <span class="ytp-lumeo-item-val" data-val="subtitles">双语</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Target Language -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="language">
                  <span class="ytp-lumeo-item-label">目标语言</span>
                  <span class="ytp-lumeo-item-val" data-val="language">越南语</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Secondary Subtitle (Bilingual mode) -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="secondarylanguage" data-lumeo-secondary-row>
                  <span class="ytp-lumeo-item-label">第二字幕</span>
                  <span class="ytp-lumeo-item-val" data-val="secondarylanguage">原始音频</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- AI Voice -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="voice" data-ec-voice-row>
                  <span class="ytp-lumeo-item-label">AI 音色</span>
                  <span class="ytp-lumeo-item-val" data-val="voice">自动</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Original Volume -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="originalvolume">
                  <span class="ytp-lumeo-item-label">原声音量</span>
                  <span class="ytp-lumeo-item-val" data-val="originalvolume">18%</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Dubbed Voice Volume -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="voicevolume">
                  <span class="ytp-lumeo-item-label">配音音量</span>
                  <span class="ytp-lumeo-item-val" data-val="voicevolume">100%</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Font size -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="fontsize">
                  <span class="ytp-lumeo-item-label">字号</span>
                  <span class="ytp-lumeo-item-val" data-val="fontsize">100%</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Background opacity -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="opacity">
                  <span class="ytp-lumeo-item-label">背景不透明度</span>
                  <span class="ytp-lumeo-item-val" data-val="opacity">75%</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Character edge style -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="edge">
                  <span class="ytp-lumeo-item-label">文字描边样式</span>
                  <span class="ytp-lumeo-item-val" data-val="edge">投影</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Subtitle order -->
                <button type="button" class="ytp-lumeo-menu-item" data-open-sub="order">
                  <span class="ytp-lumeo-item-label">字幕顺序</span>
                  <span class="ytp-lumeo-item-val" data-val="order">译文在上</span>
                  <span class="ytp-lumeo-item-arrow">›</span>
                </button>

                <!-- Reset Subtitle Position -->
                <button type="button" class="ytp-lumeo-menu-item ytp-lumeo-item-reset" data-lumeo-reset-pos title="把字幕位置重置为默认的底部居中">
                  <span class="ytp-lumeo-item-label" style="display: inline-flex; align-items: center; gap: 6px;">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 13px; height: 13px;">
                      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                      <path d="M3 3v5h5"/>
                    </svg>
                    重置字幕位置
                  </span>
                </button>
              </div>
            </div>

            <!-- Submenu View -->
            <div class="ytp-lumeo-sub-container" data-lumeo-sub-container style="display: none;"></div>
          </div>
        </div>

        <!-- Preserved DOM nodes for backward-compatibility with tests & content.js -->
        <div style="display: none !important;">
          <button data-lumeo-font-dec type="button"></button>
          <button data-lumeo-font-inc type="button"></button>
          <span data-lumeo-font-val>22px</span>
          <select class="ec-select ytp-lumeo-select" data-ec-language aria-label="目标语言"></select>
          <select class="ec-select ytp-lumeo-select" data-ec-tier aria-label="Lumeo 模式">
            <option value="caption">免费字幕</option>
            <option value="standard">标准配音</option>
            <option value="realtime">实时配音</option>
          </select>
          <select class="ec-select ytp-lumeo-select" data-ec-voice aria-label="AI 音色"></select>
          <select class="ec-select ytp-lumeo-select" data-ec-layout-preset aria-label="字幕布局模式">
            <option value="stacked">双语（原文 + 译文）</option>
            <option value="translated-only">仅译文</option>
            <option value="source-only">仅原文</option>
          </select>
          <select class="ec-select ytp-lumeo-select" data-lumeo-subtitle-order aria-label="字幕上下顺序">
            <option value="translation-top">译文在上</option>
            <option value="source-top">原文在上</option>
          </select>
          <button type="button" class="ec-btn-stop-session ytp-lumeo-btn-stop" data-ec-stop title="停止正在进行的翻译"></button>
          <button type="button" class="ytp-lumeo-link-options" data-ec-open-options></button>
          <div class="ec-body" data-ec-body><div class="ec-target" data-ec-target></div></div>
          <div class="ec-toolbar">
            <span class="ec-toolbar-cap" data-ec-tts-cap hidden></span>
            <button data-ec-settings hidden aria-label="快捷设置" type="button"></button>
            <button data-ec-pip hidden aria-label="画中画字幕" type="button"></button>
            <button data-ec-transcript hidden aria-label="字幕文稿" type="button"></button>
            <button data-ec-help hidden aria-label="键盘快捷键" type="button"></button>
          </div>
          <div class="ec-style-popover" data-ec-settings-panel hidden>
            <input type="range" data-ec-style-size min="12" max="36" step="1" value="22">
            <output data-ec-style-size-value>22px</output>
            <input type="range" data-ec-style-position min="0" max="80" step="1" value="28">
            <output data-ec-style-position-value>28%</output>
            <input type="range" data-ec-original-volume min="0" max="100" step="1" value="100">
            <output data-ec-original-volume-value>100%</output>
            <input type="range" data-ec-voice-volume min="0" max="100" step="1" value="100">
            <output data-ec-voice-volume-value>100%</output>
            <input type="checkbox" data-ec-mute-original>
            <input type="checkbox" data-ec-show-translated checked>
            <input type="checkbox" data-ec-show-source checked>
            <input type="checkbox" data-ec-high-contrast>
          </div>
        </div>
      `;
      const moviePlayer = doc.querySelector("#movie_player, .html5-video-player");
      const targetContainer = doc.fullscreenElement || doc.webkitFullscreenElement || moviePlayer || doc.body || doc.documentElement;
      try {
        targetContainer.appendChild(root);
      } catch {
        (doc.body || doc.documentElement).appendChild(root);
      }
      elements = mapElements();
      const initialLang = options.targetLanguage || "en";
      populateLanguages(initialLang);
      bindShortcuts();
      bindDragResize();
      applyLayout();
      updateMenuLabels();
      bindYouTubeObserver();
      win.addEventListener("resize", applyLayout);
      doc.addEventListener("keydown", handleShortcutKeydown);
      doc.addEventListener("fullscreenchange", handleFullscreenChange);
      doc.addEventListener("webkitfullscreenchange", handleFullscreenChange);
      buildFloatingButton();
      return root;
    }

    function handleFullscreenChange() {
      if (!root) return;
      const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
      if (fsEl) {
        if (!fsEl.contains(root)) {
          try { fsEl.appendChild(root); } catch {}
        }
      } else {
        const moviePlayer = doc.querySelector("#movie_player, .html5-video-player");
        const defaultContainer = moviePlayer || doc.body || doc.documentElement;
        if (root.parentElement !== defaultContainer) {
          try { defaultContainer.appendChild(root); } catch {}
        }
      }
      applyLayout();
    }

    function mapElements() {
      return {
        langSelect: root.querySelector("[data-ec-language]"),
        tierSelect: root.querySelector("[data-ec-tier]"),
        voiceSelect: root.querySelector("[data-ec-voice]"),
        ttsCap: root.querySelector("[data-ec-tts-cap]"),
        hideBtn: root.querySelector("[data-ec-hide]"),
        toggleSessionBtn: root.querySelector("[data-lumeo-toggle-session]"),
        stopBtn: root.querySelector("[data-ec-stop]"),
        pipBtn: root.querySelector("[data-ec-pip]"),
        transcriptBtn: root.querySelector("[data-ec-transcript], [data-lumeo-toggle-transcript]"),
        helpBtn: root.querySelector("[data-ec-help]"),
        settingsBtn: root.querySelector("[data-ec-settings]"),
        settingsPanel: root.querySelector("[data-ec-settings-panel]"),
        openOptionsBtn: root.querySelector("[data-ec-open-options]"),
        drag: root.querySelector("[data-ec-drag]"),
        styleSize: root.querySelector("[data-ec-style-size]"),
        styleSizeValue: root.querySelector("[data-ec-style-size-value]"),
        stylePosition: root.querySelector("[data-ec-style-position]"),
        stylePositionValue: root.querySelector("[data-ec-style-position-value]"),
        layoutPreset: root.querySelector("[data-ec-layout-preset]"),
        highContrast: root.querySelector("[data-ec-high-contrast]"),
        originalVolume: root.querySelector("[data-ec-original-volume]"),
        originalVolumeValue: root.querySelector("[data-ec-original-volume-value]"),
        voiceVolume: root.querySelector("[data-ec-voice-volume]"),
        voiceVolumeValue: root.querySelector("[data-ec-voice-volume-value]"),
        muteOriginal: root.querySelector("[data-ec-mute-original]"),
        showTranslated: root.querySelector("[data-ec-show-translated]"),
        showSource: root.querySelector("[data-ec-show-source]"),
        target: root.querySelector("[data-ec-target]"),
        body: root.querySelector("[data-ec-body]"),
        status: root.querySelector(".ec-dot"),
        fontDec: root.querySelector("[data-lumeo-font-dec]"),
        fontInc: root.querySelector("[data-lumeo-font-inc]"),
        fontVal: root.querySelector("[data-lumeo-font-val]"),
        resetPos: root.querySelector("[data-lumeo-reset-pos]"),
        subtitleOrder: root.querySelector("[data-lumeo-subtitle-order]"),
        backBtn: root.querySelector("[data-lumeo-back]"),
        backTitle: root.querySelector("[data-lumeo-back-title]"),
        brand: root.querySelector("[data-lumeo-brand]"),
        rootView: root.querySelector("[data-lumeo-root-view]"),
        subContainer: root.querySelector("[data-lumeo-sub-container]"),
        statusBadge: root.querySelector("[data-lumeo-status-badge]"),
        captionFallback: root.querySelector("[data-lumeo-caption-fallback]"),
        source: null,
        history: null,
      };
    }

    function populateLanguages(selectedCode) {
      if (!elements.langSelect) return;
      elements.langSelect.replaceChildren();
      for (const [code, name] of languages) {
        const opt = doc.createElement("option");
        opt.value = code;
        opt.textContent = name;
        elements.langSelect.appendChild(opt);
      }
      if (selectedCode) {
        elements.langSelect.value = selectedCode;
      }
    }

    function toggleSideCollapsed(forceState) {
      if (!root) {
        build();
        layout.sideCollapsed = typeof forceState === "boolean" ? forceState : false;
      } else {
        layout.sideCollapsed = typeof forceState === "boolean" ? forceState : !layout.sideCollapsed;
      }
      if (layout.sideCollapsed) {
        closeSubmenu();
      } else if (root) {
        root.hidden = false;
      }
      saveLayout();
      applyLayout();
    }

    function isOpen() {
      return Boolean(root && !layout.sideCollapsed && !root.hidden);
    }

    function applyCaptionStyle(captionStyle = {}) {
      if (!root) return;
      const fontSize = captionStyle.fontSize || 22;
      const bottomOffset = captionStyle.bottomOffset || 14;
      currentFontSize = fontSize;
      if (captionStyle.subBackgroundOpacity != null) {
        currentBgOpacity = typeof captionStyle.subBackgroundOpacity === "number" && captionStyle.subBackgroundOpacity <= 1
          ? Math.round(captionStyle.subBackgroundOpacity * 100)
          : Number(captionStyle.subBackgroundOpacity);
      }
      if (captionStyle.subShadowStyle) {
        currentShadowStyle = captionStyle.subShadowStyle;
      }
      if (captionStyle.subtitleOrder && elements.subtitleOrder) {
        elements.subtitleOrder.value = captionStyle.subtitleOrder;
        currentSubtitleOrder = captionStyle.subtitleOrder;
      }
      if (captionStyle.secondaryLanguage) {
        currentSecondaryLanguage = captionStyle.secondaryLanguage;
      }
      if (captionStyle.originalVolume !== undefined) {
        currentOriginalVolume = Number(captionStyle.originalVolume);
      }
      if (captionStyle.voiceVolume !== undefined) {
        currentVoiceVolume = Number(captionStyle.voiceVolume);
      }
      root.style.setProperty("--lumeo-caption-font-size", `${fontSize}px`);
      root.style.setProperty("--lumeo-caption-bottom-offset", `${bottomOffset}%`);
      root.classList.toggle("ec-hide-source-line", captionStyle.showSource === false || captionStyle.layoutPreset === "translated-only");
      root.classList.toggle("ec-hide-translated-line", captionStyle.layoutPreset === "source-only");
      root.classList.toggle("ec-caption-high-contrast", !!captionStyle.highContrast);
      updateMenuLabels();
      applyLiveCaptionStyle();
    }

    function syncCaptionControls(captionStyle = {}) {
      const fontSize = captionStyle.fontSize || 22;
      const bottomOffset = captionStyle.bottomOffset || 14;
      currentFontSize = fontSize;
      if (captionStyle.subBackgroundOpacity != null) {
        const raw = captionStyle.subBackgroundOpacity;
        currentBgOpacity = typeof raw === "number" && raw <= 1 ? Math.round(raw * 100) : Number(raw);
      }
      if (captionStyle.subShadowStyle) {
        currentShadowStyle = captionStyle.subShadowStyle;
      }
      if (captionStyle.subtitleOrder) {
        currentSubtitleOrder = captionStyle.subtitleOrder;
        if (elements.subtitleOrder) elements.subtitleOrder.value = captionStyle.subtitleOrder;
      }
      if (captionStyle.secondaryLanguage) {
        currentSecondaryLanguage = captionStyle.secondaryLanguage;
      }
      if (captionStyle.originalVolume !== undefined) {
        currentOriginalVolume = Number(captionStyle.originalVolume);
      }
      if (captionStyle.voiceVolume !== undefined) {
        currentVoiceVolume = Number(captionStyle.voiceVolume);
      }
      if (captionStyle.targetLanguage && elements.langSelect) {
        elements.langSelect.value = captionStyle.targetLanguage;
      }
      if (elements.styleSize) elements.styleSize.value = String(fontSize);
      if (elements.styleSizeValue) elements.styleSizeValue.value = `${fontSize}px`;
      if (elements.stylePosition) elements.stylePosition.value = String(bottomOffset);
      if (elements.stylePositionValue) elements.stylePositionValue.value = `${bottomOffset}%`;
      if (elements.highContrast) elements.highContrast.checked = !!captionStyle.highContrast;
      if (elements.layoutPreset) elements.layoutPreset.value = captionStyle.layoutPreset || "stacked";
      if (elements.originalVolume) elements.originalVolume.value = String(captionStyle.originalVolume ?? 18);
      if (elements.originalVolumeValue) elements.originalVolumeValue.value = String(captionStyle.originalVolume ?? 18);
      if (elements.voiceVolume) elements.voiceVolume.value = String(captionStyle.voiceVolume ?? 100);
      if (elements.voiceVolumeValue) elements.voiceVolumeValue.value = String(captionStyle.voiceVolume ?? 100);
      if (elements.muteOriginal) elements.muteOriginal.checked = !!captionStyle.muteOriginal;
      if (elements.showTranslated) elements.showTranslated.checked = captionStyle.showTranslatedSub !== false;
      if (elements.showSource) elements.showSource.checked = captionStyle.showSourceSub !== false;
      updateMenuLabels();
      applyLiveCaptionStyle();
    }

    function setState(state) {
      if (root) root.dataset.state = state;
    }

    function setStatusText(text) {
      currentStatusText = String(text || "").trim();
      if (elements.statusBadge) {
        if (currentStatusText) {
          elements.statusBadge.textContent = currentStatusText;
          elements.statusBadge.style.display = "flex";
          elements.statusBadge.title = currentStatusText;
        } else {
          elements.statusBadge.textContent = "";
          elements.statusBadge.style.display = "none";
        }
      }
      if (elements.status) {
        elements.status.title = currentStatusText ? `Lumeo：${currentStatusText}` : "Lumeo：就绪";
      }
    }

    function setCaptionFallbackChoice(choice) {
      const host = elements.captionFallback;
      if (!host) return;
      host.replaceChildren(...(choice ? [choice] : []));
      host.hidden = !choice;
      if (choice) {
        closeSubmenu();
        toggleSideCollapsed(false);
      }
    }

    function showToast(text, opts, durationMs) {
      if (!root) return;
      if (typeof opts === "number") { durationMs = opts; opts = null; }
      if (!durationMs) durationMs = 8000;
      let toast = root.querySelector(".ec-toast");
      if (toast) toast.remove();
      toast = doc.createElement("div");
      toast.className = "ec-toast";
      toast.textContent = String(text || "");
      if (opts && opts.cta) {
        toast.append(" ");
        const a = doc.createElement("a");
        const safeUrl = String(opts.cta).trim();
        if (safeUrl.startsWith("https://") || safeUrl.startsWith("http://")) {
          a.href = safeUrl;
        } else {
          a.href = "#";
        }
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = String(opts.ctaLabel || "打开");
        toast.appendChild(a);
      }
      root.appendChild(toast);
      win.setTimeout(() => toast.remove(), durationMs);
    }

    function bindShortcuts() {
      elements.helpBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        showShortcutHelp();
      });
      elements.settingsBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        if (elements.settingsPanel) elements.settingsPanel.hidden = !elements.settingsPanel.hidden;
      });
      elements.hideBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleSideCollapsed();
      });
      elements.toggleSessionBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        // Loading also cancels: the caption-fetch phase is bounded, and a
        // stuck spinner must never trap the user without an out. Previously
        // this branch restarted a session instead of stopping it.
        if (isTranslating || isLoading) {
          if (typeof options.onStopSession === "function") {
            options.onStopSession();
          } else if (elements.stopBtn) {
            elements.stopBtn.click();
          }
        } else {
          if (typeof options.onStartSession === "function") {
            options.onStartSession();
          }
        }
      });
      elements.stopBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        if (typeof options.onStopSession === "function") {
          options.onStopSession();
        }
      });
      elements.pipBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
      });
      elements.transcriptBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        if (typeof options.onToggleTranscript === "function") {
          const res = options.onToggleTranscript();
          if (typeof res === "boolean") {
            setTranscriptActive(res);
          } else {
            elements.transcriptBtn?.classList.toggle("is-active");
          }
        }
      });

      // Stepper buttons for font size
      elements.fontDec?.addEventListener("click", (e) => {
        e.stopPropagation();
        stepFontSize(-2);
      });
      elements.fontInc?.addEventListener("click", (e) => {
        e.stopPropagation();
        stepFontSize(2);
      });

      // Reset dragged subtitle position
      elements.resetPos?.addEventListener("click", (e) => {
        e.stopPropagation();
        resetPopoverPosition();
        try {
          storage.removeItem("lumeoSubPosition");
          win.localStorage?.removeItem("lumeoSubPosition");
        } catch {}
        try {
          if (typeof chrome !== "undefined" && chrome.storage?.local) {
            chrome.storage.local.remove("lumeoSubPosition");
          }
        } catch {}
        try {
          win.dispatchEvent(new win.CustomEvent("lumeo:reset-sub-position"));
        } catch {}
        if (typeof options.onResetPosition === "function") {
          try { options.onResetPosition(); } catch {}
        }
        showToast("字幕位置已重置为底部居中", 3000);
      });

      // Subtitle order
      elements.subtitleOrder?.addEventListener("change", (e) => {
        e.stopPropagation();
        const nextOrder = elements.subtitleOrder.value;
        currentSubtitleOrder = nextOrder;
        try {
          if (typeof chrome !== "undefined" && chrome.storage?.local) {
            chrome.storage.local.set({ subtitleOrder: nextOrder });
          }
        } catch {}
        updateMenuLabels();
      });

      // Back button in submenu header
      elements.backBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        closeSubmenu();
      });

      // Menu items that open submenus
      root.querySelectorAll("[data-open-sub]").forEach((item) => {
        item.addEventListener("click", (e) => {
          e.stopPropagation();
          const subKey = item.getAttribute("data-open-sub");
          if (subKey) openSubmenu(subKey);
        });
      });

      // Init settings from storage
      try {
        if (typeof chrome !== "undefined" && chrome.storage?.local) {
          chrome.storage.local.get(["fontSize", "subtitleOrder", "subBackgroundOpacity", "subShadowStyle", "targetLanguage", "layoutPreset", "originalVolume", "voiceVolume", "tier"], (items) => {
            if (items?.fontSize) {
              currentFontSize = Number(items.fontSize);
              if (elements.fontVal) elements.fontVal.textContent = `${currentFontSize}px`;
              if (elements.styleSize) elements.styleSize.value = currentFontSize;
            }
            if (items?.subBackgroundOpacity != null) {
              currentBgOpacity = Number(items.subBackgroundOpacity);
            }
            if (items?.subShadowStyle) {
              currentShadowStyle = items.subShadowStyle;
            }
            if (items?.subtitleOrder) {
              currentSubtitleOrder = items.subtitleOrder;
              if (elements.subtitleOrder) elements.subtitleOrder.value = items.subtitleOrder;
            }
            if (items?.targetLanguage && elements.langSelect) {
              elements.langSelect.value = items.targetLanguage;
            }
            if (items?.tier && elements.tierSelect) {
              elements.tierSelect.value = items.tier;
            }
            if (items?.layoutPreset && elements.layoutPreset) {
              elements.layoutPreset.value = items.layoutPreset;
            }
            if (items?.originalVolume != null) {
              currentOriginalVolume = Number(items.originalVolume);
              if (elements.originalVolume) elements.originalVolume.value = String(currentOriginalVolume);
            }
            if (items?.voiceVolume != null) {
              currentVoiceVolume = Number(items.voiceVolume);
              if (elements.voiceVolume) elements.voiceVolume.value = String(currentVoiceVolume);
            }
            updateMenuLabels();
            applyLiveCaptionStyle();
          });
        }
      } catch {}

      try {
        if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
          chrome.storage.onChanged.addListener((changes, area) => {
            if (area === "local") {
              if (changes.fontSize?.newValue != null) {
                currentFontSize = Number(changes.fontSize.newValue);
                if (elements.styleSize) elements.styleSize.value = currentFontSize;
              }
              if (changes.subBackgroundOpacity?.newValue != null) {
                const raw = changes.subBackgroundOpacity.newValue;
                currentBgOpacity = typeof raw === "number" && raw <= 1 ? Math.round(raw * 100) : Number(raw);
              }
              if (changes.subShadowStyle?.newValue != null) {
                currentShadowStyle = changes.subShadowStyle.newValue;
              }
              if (changes.subtitleOrder?.newValue != null) {
                currentSubtitleOrder = changes.subtitleOrder.newValue;
                if (elements.subtitleOrder) elements.subtitleOrder.value = currentSubtitleOrder;
              }
              if (changes.targetLanguage?.newValue != null && elements.langSelect) {
                elements.langSelect.value = changes.targetLanguage.newValue;
              }
              if (changes.tier?.newValue != null && elements.tierSelect) {
                elements.tierSelect.value = changes.tier.newValue;
              }
              if (changes.layoutPreset?.newValue != null && elements.layoutPreset) {
                elements.layoutPreset.value = changes.layoutPreset.newValue;
              }
              if (changes.originalVolume?.newValue != null) {
                currentOriginalVolume = Number(changes.originalVolume.newValue);
                if (elements.originalVolume) elements.originalVolume.value = String(currentOriginalVolume);
              }
              if (changes.voiceVolume?.newValue != null) {
                currentVoiceVolume = Number(changes.voiceVolume.newValue);
                if (elements.voiceVolume) elements.voiceVolume.value = String(currentVoiceVolume);
              }
              updateMenuLabels();
              applyLiveCaptionStyle();
            }
          });
        }
      } catch {}

      root.querySelectorAll("[data-ec-open-options]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const fallbackOpen = () => {
            try {
              const url = chrome.runtime?.getURL?.("options.html");
              if (url) window.open(url, "_blank");
            } catch {}
          };
          // If the background never acks (e.g. service worker unreachable),
          // open the options page directly instead of a dead gear button.
          let done = false;
          let timer = null;
          const finish = (openFallback) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            if (openFallback) fallbackOpen();
          };
          try {
            chrome.runtime?.sendMessage?.({ type: "OPEN_OPTIONS_PAGE" }, () => {
              finish(!!chrome.runtime?.lastError);
            });
            timer = setTimeout(() => finish(true), 2500);
          } catch {
            finish(true);
          }
        });
      });

      root.querySelectorAll("button, select, input, label").forEach((el) => {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
      });

      root.addEventListener("click", (e) => {
        if (layout.sideCollapsed && !e.target.closest("[data-ec-stop]")) {
          toggleSideCollapsed();
          return;
        }
        if (elements.settingsPanel && !elements.settingsPanel.hidden && !e.target.closest("[data-ec-settings], [data-ec-settings-panel]")) {
          elements.settingsPanel.hidden = true;
        }
      });

      bindDragResize();
      return root;
    }

    function setTranscriptActive(active) {
      if (elements.transcriptBtn) {
        elements.transcriptBtn.classList.toggle("is-active", !!active);
      }
    }

    function updateSessionControls() {
      if (!elements.toggleSessionBtn) return;
      const setButtonContent = (iconClass, iconText, labelText) => {
        const icon = doc.createElement("span");
        icon.className = iconClass;
        if (iconText) icon.textContent = iconText;
        const text = doc.createElement("span");
        text.className = "ytp-lumeo-session-text";
        text.textContent = labelText;
        elements.toggleSessionBtn.replaceChildren(icon, text);
      };
      if (isLoading) {
        elements.toggleSessionBtn.classList.remove("is-start", "is-stop");
        elements.toggleSessionBtn.classList.add("is-loading");
        elements.toggleSessionBtn.title = "正在加载翻译...";
        elements.toggleSessionBtn.setAttribute("aria-label", "正在加载翻译");
        setButtonContent("ytp-lumeo-session-spinner", "", currentStatusText || "正在加载并翻译...");
      } else if (isTranslating) {
        elements.toggleSessionBtn.classList.remove("is-start", "is-loading");
        elements.toggleSessionBtn.classList.add("is-stop");
        elements.toggleSessionBtn.title = "停止当前翻译";
        elements.toggleSessionBtn.setAttribute("aria-label", "停止翻译");
        setButtonContent("ytp-lumeo-session-icon", "⏹", "停止翻译");
      } else {
        elements.toggleSessionBtn.classList.remove("is-stop", "is-loading");
        elements.toggleSessionBtn.classList.add("is-start");
        elements.toggleSessionBtn.title = "开始实时翻译";
        elements.toggleSessionBtn.setAttribute("aria-label", "开始翻译");
        setButtonContent("ytp-lumeo-session-icon", "▶", "开始翻译");
      }
    }

    function setSessionState(sessionState = {}) {
      if (typeof sessionState.isTranslating === "boolean") {
        isTranslating = sessionState.isTranslating;
      }
      if (typeof sessionState.isLoading === "boolean") {
        isLoading = sessionState.isLoading;
      }
      if (typeof sessionState.statusText === "string") {
        currentStatusText = sessionState.statusText;
        setStatusText(currentStatusText);
      }
      updateSessionControls();
      updateYouTubeControlButton();
    }

    function stepFontSize(delta) {
      const current = Number(elements.styleSize?.value || currentFontSize || 22);
      const next = Math.min(36, Math.max(14, current + delta));
      currentFontSize = next;
      if (elements.fontVal) elements.fontVal.textContent = `${next}px`;
      if (elements.styleSize) {
        elements.styleSize.value = next;
        elements.styleSize.dispatchEvent(new win.Event("input", { bubbles: true }));
      }
      if (elements.styleSizeValue) elements.styleSizeValue.textContent = `${next}px`;
      try {
        if (typeof chrome !== "undefined" && chrome.storage?.local) {
          chrome.storage.local.set({ fontSize: next });
        }
      } catch {}
      applyLiveCaptionStyle();
      updateMenuLabels();
    }

    function showShortcutHelp() {
      showToast("快捷键：Esc 最小化，? 或 h 显示帮助，Ctrl/Cmd+Shift+L 开关", 6000);
    }

    function handleShortcutKeydown(e) {
      if (!root || isEditableTarget(e.target)) return;
      const overlayFocused = root.contains(doc.activeElement) || root.contains(e.target);
      const key = String(e.key || "").toLowerCase();

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === "l") {
        root.hidden = !root.hidden;
        e.preventDefault();
        return;
      }

      if (e.key === "Escape") {
        const isBodyOrNull = !doc.activeElement || doc.activeElement === doc.body || doc.activeElement === doc.documentElement;
        if (isOpen() && (overlayFocused || isBodyOrNull)) {
          toggleSideCollapsed(true);
          e.preventDefault();
          return;
        }
      }

      if (!overlayFocused) return;

      if (key === "?" || key === "h") {
        showShortcutHelp();
        e.preventDefault();
      }
    }

    function isEditableTarget(target) {
      if (!target || target === doc || target === win) return false;
      const element = target.nodeType === 1 ? target : target.parentElement;
      if (!element) return false;
      return !!element.closest("input, textarea, select, [contenteditable]") || !!element.isContentEditable;
    }

    function destroy() {
      if (!root) return;
      if (ytPollTimer) {
        try { win.clearInterval(ytPollTimer); } catch {}
        ytPollTimer = null;
      }
      if (ytObserver) {
        try { ytObserver.disconnect(); } catch {}
        ytObserver = null;
      }
      if (ytButton) {
        try { ytButton.remove(); } catch {}
        ytButton = null;
      }
      win.removeEventListener("resize", applyLayout);
      doc.removeEventListener("keydown", handleShortcutKeydown);
      doc.removeEventListener("fullscreenchange", handleFullscreenChange);
      doc.removeEventListener("webkitfullscreenchange", handleFullscreenChange);
      root.remove();
      root = null;
      elements = {};
    }

    function bindDragResize() {
      const header = root.querySelector(".ytp-lumeo-header") || root.querySelector(".ec-header");
      if (!header) return;

      let isDragging = false;
      let dragStartX = 0;
      let dragStartY = 0;
      let initialRootRect = null;
      let initialPlayerRect = null;

      const onPointerDown = (e) => {
        if (e.button !== 0) return;
        if (e.target.closest("button, select, input, a, .ytp-lumeo-icon-btn, .ytp-lumeo-back-btn")) return;

        const player = typeof doc !== "undefined" ? doc.querySelector("#movie_player, .html5-video-player") : null;
        const container = player || doc.body;

        isDragging = true;
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        initialRootRect = root.getBoundingClientRect();
        initialPlayerRect = container.getBoundingClientRect();

        try { header.setPointerCapture?.(e.pointerId); } catch {}
      };

      const onPointerMove = (e) => {
        if (!isDragging || !initialRootRect || !initialPlayerRect) return;
        const dx = e.clientX - dragStartX;
        const dy = e.clientY - dragStartY;

        const playerW = Math.max(1, initialPlayerRect.width);
        const playerH = Math.max(1, initialPlayerRect.height);
        const popW = initialRootRect.width;
        const popH = initialRootRect.height;

        const rawLeft = initialRootRect.left - initialPlayerRect.left + dx;
        const rawTop = initialRootRect.top - initialPlayerRect.top + dy;

        const clampedLeft = Math.max(8, Math.min(rawLeft, playerW - popW - 8));
        const clampedTop = Math.max(8, Math.min(rawTop, playerH - popH - 52));

        layout = { ...layout, left: clampedLeft, top: clampedTop, customPosition: true };
        root.style.left = `${clampedLeft}px`;
        root.style.top = `${clampedTop}px`;
        root.style.right = "auto";
        root.style.bottom = "auto";
      };

      const onPointerUp = (e) => {
        if (!isDragging) return;
        isDragging = false;
        try { header.releasePointerCapture?.(e.pointerId); } catch {}
        saveLayout();
        if (typeof options.onLayoutChange === "function") {
          try { options.onLayoutChange(layout); } catch {}
        }
      };

      header.addEventListener("pointerdown", onPointerDown);
      header.addEventListener("pointermove", onPointerMove);
      header.addEventListener("pointerup", onPointerUp);
      header.addEventListener("pointercancel", onPointerUp);

      header.addEventListener("dblclick", (e) => {
        if (e.target.closest("button, select, input, a, .ytp-lumeo-icon-btn, .ytp-lumeo-back-btn")) return;
        resetPopoverPosition();
      });
    }

    function resetPopoverPosition() {
      layout = { ...layout, left: null, top: null, customPosition: false };
      saveLayout();
      applyLayout();
      if (typeof options.onResetPosition === "function") {
        try { options.onResetPosition(); } catch {}
      }
    }

    return {
      build,
      destroy,
      getRoot: () => root,
      getElements: () => elements,
      applyLayout,
      refreshLayoutKey,
      applyCaptionStyle,
      syncCaptionControls,
      setState,
      setStatusText,
      setSessionState,
      setCaptionFallbackChoice,
      isTranslating: () => isTranslating,
      showToast,
      toggleSideCollapsed,
      isOpen,
      ensureYouTubeControlButton,
      getYouTubeControlButton: () => ytButton,
      updateMenuLabels,
      setTranscriptActive,
    };
  }

  window.LumeoOverlay = {
    __loaded: true,
    createOverlayController,
  };
})();
