// Lumeo Options Page Controller
(() => {
  "use strict";

  const STORAGE = typeof chrome !== "undefined" && chrome.storage?.local ? chrome.storage.local : {
    get: async (defaults) => ({ ...defaults }),
    set: async () => {},
    remove: async () => {},
    clear: async () => {},
  };

  const DEFAULT_SETTINGS = {
    tier: "caption",
    translateProvider: "google-free",
    targetLanguage: "en",
    sttProvider: "none",
    dubProvider: "self-hosted-gateway",
    realtimeProvider: "kyma-realtime",
    realtimeVoice: "marin",
    showSource: true,
    showSourceSub: true,
    showTranslatedSub: true,
    geminiKey: "",
    geminiModel: "gemini-3.5-flash-lite",
    openaiKey: "",
    openaiModel: "gpt-4o-mini",
    openRouterKey: "",
    openRouterModel: "openrouter/free",
    groqApiKey: "",
    groqModel: "openai/gpt-oss-120b",
    kymaKey: "",
    sonioxApiKey: "",
    elevenLabsKey: "",
    minimaxKey: "",
    replicateKey: "",
    huggingFaceToken: "",
    googleCloudKey: "",
    translationContext: "",
    libreTranslateUrl: "",
    libreTranslateKey: "",
    customProxyBaseUrl: "",
    customProxyApiKey: "",
    customProxyModelId: "",
    captionTtsProvider: "off",
    standardVoice: "",
    customTtsPreset: "custom",
    customTtsBaseUrl: "",
    customTtsApiKey: "",
    customTtsVoiceId: "",
    customTtsModelId: "",
    gatewayBaseUrl: "",
    gatewayFallbackBaseUrl: "",
    gatewayToken: "",
    gatewayTranslateModel: "gemini-3.5-flash-lite",
    gatewaySpeechModel: "minimax-speech-turbo",
    gatewaySttModel: "whisper-v3-turbo",
    // Hold the picture back so the dub always lands on the right frame.
    bufferedPlayback: true,
    // Ask the gateway to stream the synthesis instead of sending one blob.
    gatewayStreaming: true,
    autoStart: false,
    smartSkipNative: false,
    autoPauseOnHover: false,
    navHotkeys: false,
    ttsSpeedMode: "auto",
    ttsSpeed: 1.0,
    voiceVolume: 100,
    originalVolume: 18,
    muteOriginal: false,
    fontSize: 22,
    bottomOffset: 14,
    highContrast: false,
    layoutPreset: "stacked",
    subtitleOrder: "translation-top",
    secondaryLanguage: "original",
    subShadowStyle: "drop-shadow",
    subBackgroundOpacity: 75,
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let saveDebounceTimer = null;

  // DOM Elements
  const tabButtons = document.querySelectorAll(".nav-tab");
  const panelSections = document.querySelectorAll(".panel-section");
  const sectionTitle = document.getElementById("sectionTitle");
  const sectionDesc = document.getElementById("sectionDesc");
  const saveToast = document.getElementById("saveToast");

  // Providers & Keys Inputs
  const tierInput = document.getElementById("tier");
  const translateProviderInput = document.getElementById("translateProvider");
  const targetLanguageInput = document.getElementById("targetLanguage");
  const translationContextInput = document.getElementById("translationContext");
  const geminiKeyInput = document.getElementById("geminiKey");
  const geminiModelInput = document.getElementById("geminiModel");
  const openaiKeyInput = document.getElementById("openaiKey");
  const openaiModelInput = document.getElementById("openaiModel");
  const groqApiKeyInput = document.getElementById("groqApiKey");
  const sonioxApiKeyInput = document.getElementById("sonioxApiKey");
  const kymaKeyInput = document.getElementById("kymaKey");
  const customProxyBaseUrlInput = document.getElementById("customProxyBaseUrl");
  const customProxyApiKeyInput = document.getElementById("customProxyApiKey");
  const customProxyModelIdInput = document.getElementById("customProxyModelId");
  const gatewayBaseUrlInput = document.getElementById("gatewayBaseUrl");
  const gatewayFallbackBaseUrlInput = document.getElementById("gatewayFallbackBaseUrl");
  const gatewayTokenInput = document.getElementById("gatewayToken");
  const gatewayTranslateModelInput = document.getElementById("gatewayTranslateModel");
  const gatewaySpeechModelInput = document.getElementById("gatewaySpeechModel");
  const gatewaySttModelInput = document.getElementById("gatewaySttModel");

  // Audio & Voice Inputs
  const captionTtsProviderInput = document.getElementById("captionTtsProvider");
  const browserVoiceWrap = document.getElementById("browserVoiceWrap");
  const browserVoiceInput = document.getElementById("browserVoice");
  const customVoiceEngineWrap = document.getElementById("customVoiceEngineWrap");
  const customTtsPresetInput = document.getElementById("customTtsPreset");
  const customTtsBaseUrlInput = document.getElementById("customTtsBaseUrl");
  const customTtsVoiceIdInput = document.getElementById("customTtsVoiceId");
  const customTtsApiKeyInput = document.getElementById("customTtsApiKey");
  const customTtsModelIdInput = document.getElementById("customTtsModelId");
  const btnFetchCustomTtsVoices = document.getElementById("btnFetchCustomTtsVoices");
  const customTtsVoiceSelect = document.getElementById("customTtsVoiceSelect");
  const voiceVolumeInput = document.getElementById("voiceVolume");
  const voiceVolumeVal = document.getElementById("voiceVolumeVal");
  const originalVolumeInput = document.getElementById("originalVolume");
  const originalVolumeVal = document.getElementById("originalVolumeVal");
  const muteOriginalInput = document.getElementById("muteOriginal");
  const bufferedPlaybackInput = document.getElementById("bufferedPlayback");
  const gatewayStreamingInput = document.getElementById("gatewayStreaming");

  // Subtitle Appearance Inputs
  const fontSizeInput = document.getElementById("fontSize");
  const fontSizeVal = document.getElementById("fontSizeVal");
  const bottomOffsetInput = document.getElementById("bottomOffset");
  const bottomOffsetVal = document.getElementById("bottomOffsetVal");
  const layoutPresetInput = document.getElementById("layoutPreset");
  const highContrastInput = document.getElementById("highContrast");
  const subtitleOrderInput = document.getElementById("subtitleOrder");
  const subShadowStyleInput = document.getElementById("subShadowStyle");
  const subBackgroundOpacityInput = document.getElementById("subBackgroundOpacity");
  const subBackgroundOpacityVal = document.getElementById("subBackgroundOpacityVal");
  const btnResetPosition = document.getElementById("btnResetPosition");

  // Automation Inputs
  const autoStartInput = document.getElementById("autoStart");
  const smartSkipNativeInput = document.getElementById("smartSkipNative");
  const autoPauseOnHoverInput = document.getElementById("autoPauseOnHover");
  const navHotkeysInput = document.getElementById("navHotkeys");
  const ttsSpeedModeInput = document.getElementById("ttsSpeedMode");
  const ttsSpeedInput = document.getElementById("ttsSpeed");
  const ttsSpeedWrap = document.getElementById("ttsSpeedWrap");
  const ttsSpeedVal = document.getElementById("ttsSpeedVal");

  function updateSpeechTimingVisibility() {
    const manual = ttsSpeedModeInput?.value === "manual";
    if (ttsSpeedWrap) ttsSpeedWrap.style.display = manual ? "block" : "none";
    if (ttsSpeedInput && ttsSpeedVal) ttsSpeedVal.textContent = `${Number(ttsSpeedInput.value).toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}x`;
  }

  // Presets only fill the generic fields; users can edit every value after.
  // "Free" means the provider offers a free API key or a local server.
  const CUSTOM_TTS_PRESETS = {
    elevenlabs: { baseUrl: "https://api.elevenlabs.io/v1", modelId: "eleven_flash_v2_5", voiceId: "21m00Tcm4TlvDq8ikWAM" },
    openai: { baseUrl: "https://api.openai.com/v1", modelId: "tts-1", voiceId: "alloy" },
    kyma: { baseUrl: "https://api.kymaapi.com/v1", modelId: "minimax-speech-turbo", voiceId: "female-shaonv" },
    local: { baseUrl: "http://localhost:8880/v1", modelId: "kokoro", voiceId: "af_heart" },
  };

  function applyCustomTtsPreset() {
    const preset = CUSTOM_TTS_PRESETS[customTtsPresetInput?.value];
    if (!preset) return;
    if (customTtsBaseUrlInput) customTtsBaseUrlInput.value = preset.baseUrl;
    if (customTtsModelIdInput) customTtsModelIdInput.value = preset.modelId;
    if (customTtsVoiceIdInput) customTtsVoiceIdInput.value = preset.voiceId;
    scheduleSave();
    ensureEndpointAccess(preset.baseUrl, "自定义语音引擎").catch((err) => alert(err.message));
  }

  // Preview elements
  const previewSubBox = document.getElementById("previewSubBox");
  const previewSubTranslated = document.getElementById("previewSubTranslated");
  const previewSubSource = document.getElementById("previewSubSource");

  // Cache & Action elements
  const btnClearCache = document.getElementById("btnClearCache");
  const btnExportSrt = document.getElementById("btnExportSrt");
  const cacheStatusMsg = document.getElementById("cacheStatusMsg");
  const btnResetAll = document.getElementById("btnResetAll");
  const btnConfigureShortcuts = document.getElementById("btnConfigureShortcuts");

  // Custom gateway / voice endpoints can point anywhere. The manifest keeps
  // only known providers as install-time host permissions; arbitrary origins
  // are requested at runtime from this options page, which has a user gesture.
  const browserApi = globalThis.LumeoBrowserApi;

  function originPatternForUrl(value) {
    try {
      const parsed = new URL(String(value || "").trim());
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
      return `${parsed.protocol}//${parsed.host}/*`;
    } catch {
      return "";
    }
  }

  async function ensureEndpointAccess(value, label) {
    const pattern = originPatternForUrl(value);
    if (!pattern) {
      throw new Error(`${label}: enter a valid http(s) base URL first.`);
    }
    if (!browserApi?.requestPermissions) return true;
    const granted = await browserApi.requestPermissions({ origins: [pattern] });
    if (!granted) {
      throw new Error(`${label}: host access for ${pattern} was not granted.`);
    }
    return true;
  }

  const TAB_METADATA = {
    providers: {
      title: "API 密钥与 AI 服务商",
      desc: "管理你的 AI 服务密钥。所有密钥都安全地保存在本地浏览器中。",
    },
    subtitles: {
      title: "字幕样式与外观",
      desc: "实时调整字幕的字号、位置、对比度与播放自动化行为。",
    },
    audio: {
      title: "语音与音量平衡",
      desc: "配置语音合成音色，以及视频原声与译文之间的音量平衡。",
    },
    cache: {
      title: "字幕缓存与导出",
      desc: "清除临时缓存的翻译结果，或把字幕导出为 SRT 文件。",
    },
  };

  // 1. Tab Switching
  tabButtons.forEach((tab) => {
    tab.addEventListener("click", () => {
      const targetTab = tab.dataset.tab;
      tabButtons.forEach((t) => {
        t.classList.remove("is-active");
        t.setAttribute("aria-selected", "false");
      });
      panelSections.forEach((p) => p.classList.remove("is-active"));

      tab.classList.add("is-active");
      tab.setAttribute("aria-selected", "true");
      const activePanel = document.getElementById(`panel-${targetTab}`);
      if (activePanel) activePanel.classList.add("is-active");

      const meta = TAB_METADATA[targetTab];
      if (meta) {
        sectionTitle.textContent = meta.title;
        sectionDesc.textContent = meta.desc;
      }
    });
  });

  // 2. TTS Voice Sections Toggling
  function updateTtsSectionsVisibility() {
    const provider = captionTtsProviderInput?.value;
    if (provider === "custom-voice-engine") {
      if (browserVoiceWrap) browserVoiceWrap.style.display = "none";
      if (customVoiceEngineWrap) customVoiceEngineWrap.style.display = "block";
    } else if (provider === "browser" || provider === "off") {
      if (browserVoiceWrap) browserVoiceWrap.style.display = "block";
      if (customVoiceEngineWrap) customVoiceEngineWrap.style.display = "none";
    } else {
      if (browserVoiceWrap) browserVoiceWrap.style.display = "none";
      if (customVoiceEngineWrap) customVoiceEngineWrap.style.display = "none";
    }
  }

  // 3. Populate Browser Voices
  function populateBrowserVoices() {
    if (typeof window === "undefined" || !("speechSynthesis" in window) || !browserVoiceInput) return;
    const voices = window.speechSynthesis.getVoices() || [];
    const prev = browserVoiceInput.value || currentSettings.standardVoice || "";
    const targetLang = currentSettings.targetLanguage || "en";
    const picker = window.LumeoVoicePicker;

    browserVoiceInput.innerHTML = '<option value="">Auto-pair best natural voice for language</option>';

    if (picker) {
      const topVoices = picker.getTopVoicesForLanguage(targetLang, voices);
      if (topVoices.length > 0) {
        const matchGroup = document.createElement("optgroup");
        matchGroup.label = `Recommended Natural Voices (${targetLang})`;
        topVoices.forEach((v) => {
          const opt = document.createElement("option");
          opt.value = v.voiceURI || v.name;
          opt.textContent = `${picker.cleanVoiceLabel(v.name)} (${v.lang})`;
          matchGroup.appendChild(opt);
        });
        browserVoiceInput.appendChild(matchGroup);
      }
      const topSet = new Set(topVoices.map((v) => v.name));
      const others = voices.filter((v) => !topSet.has(v.name));
      if (others.length > 0) {
        const otherGroup = document.createElement("optgroup");
        otherGroup.label = "其他全部音色";
        others.forEach((v) => {
          const opt = document.createElement("option");
          opt.value = v.voiceURI || v.name;
          opt.textContent = `${picker.cleanVoiceLabel(v.name)} (${v.lang})`;
          otherGroup.appendChild(opt);
        });
        browserVoiceInput.appendChild(otherGroup);
      }
    } else {
      const prefix = targetLang.split("-")[0].toLowerCase();
      const matching = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(prefix));
      const others = voices.filter((v) => !v.lang || !v.lang.toLowerCase().startsWith(prefix));

      if (matching.length > 0) {
        const matchGroup = document.createElement("optgroup");
        matchGroup.label = `Matching Voices (${targetLang})`;
        matching.forEach((v) => {
          const opt = document.createElement("option");
          opt.value = v.voiceURI || v.name;
          opt.textContent = `${v.name} (${v.lang})`;
          matchGroup.appendChild(opt);
        });
        browserVoiceInput.appendChild(matchGroup);
      }

      if (others.length > 0) {
        const otherGroup = document.createElement("optgroup");
        otherGroup.label = "其他全部音色";
        others.forEach((v) => {
          const opt = document.createElement("option");
          opt.value = v.voiceURI || v.name;
          opt.textContent = `${v.name} (${v.lang})`;
          otherGroup.appendChild(opt);
        });
        browserVoiceInput.appendChild(otherGroup);
      }
    }

    if (prev) browserVoiceInput.value = prev;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.onvoiceschanged = populateBrowserVoices;
    populateBrowserVoices();
  }

  // 3.5 Show the running version in the header
  try {
    const versionTag = document.getElementById("versionTag");
    const manifest = chrome?.runtime?.getManifest?.();
    if (versionTag && manifest?.version) versionTag.textContent = `Lumeo v${manifest.version}`;
  } catch {}

  // 4. Load Settings from Storage
  async function loadSettings() {
    try {
      currentSettings = { ...DEFAULT_SETTINGS, ...await STORAGE.get(DEFAULT_SETTINGS) };

      // Also read caption style from localStorage if present
      try {
        const style = JSON.parse(localStorage.getItem("lumeoCaptionStyle") || "{}");
        for (const [key, value] of Object.entries(style)) {
          if (Object.hasOwn(DEFAULT_SETTINGS, key)) currentSettings[key] = value;
        }
      } catch {}

      // Seamless migration of openRouterKey to Custom AI Gateway
      if (currentSettings.openRouterKey && !currentSettings.customProxyApiKey) {
        currentSettings.customProxyApiKey = currentSettings.openRouterKey;
        currentSettings.customProxyBaseUrl = currentSettings.customProxyBaseUrl || "https://openrouter.ai/api/v1";
        currentSettings.customProxyModelId = currentSettings.customProxyModelId || currentSettings.openRouterModel || "openrouter/free";
      }
      if (currentSettings.translateProvider === "openrouter") {
        currentSettings.translateProvider = "custom-gateway";
      }

      populateInputs();
      updatePreview();
      updateTtsSectionsVisibility();
      populateBrowserVoices();
    } catch (err) {
      console.error("加载设置失败：", err);
    }
  }

  function populateInputs(skipElementId = null) {
    const shouldUpdate = (el) => el && el.id !== skipElementId;

    if (shouldUpdate(tierInput)) tierInput.value = currentSettings.tier || "caption";
    if (shouldUpdate(translateProviderInput)) translateProviderInput.value = currentSettings.translateProvider || "google-free";
    if (shouldUpdate(targetLanguageInput)) targetLanguageInput.value = currentSettings.targetLanguage || "en";
    if (shouldUpdate(translationContextInput)) translationContextInput.value = currentSettings.translationContext || "";
    if (shouldUpdate(geminiKeyInput)) geminiKeyInput.value = currentSettings.geminiKey || "";
    if (shouldUpdate(geminiModelInput)) {
      geminiModelInput.value = currentSettings.geminiModel || "gemini-3.5-flash-lite";
      // A saved model that is no longer offered leaves the select empty.
      if (!geminiModelInput.value) geminiModelInput.value = "gemini-3.5-flash-lite";
    }
    if (shouldUpdate(openaiKeyInput)) openaiKeyInput.value = currentSettings.openaiKey || "";
    if (shouldUpdate(openaiModelInput)) openaiModelInput.value = currentSettings.openaiModel || "gpt-4o-mini";
    if (shouldUpdate(groqApiKeyInput)) groqApiKeyInput.value = currentSettings.groqApiKey || "";
    if (shouldUpdate(sonioxApiKeyInput)) sonioxApiKeyInput.value = currentSettings.sonioxApiKey || "";
    if (shouldUpdate(kymaKeyInput)) kymaKeyInput.value = currentSettings.kymaKey || "";
    if (shouldUpdate(customProxyBaseUrlInput)) customProxyBaseUrlInput.value = currentSettings.customProxyBaseUrl || "";
    if (shouldUpdate(customProxyApiKeyInput)) customProxyApiKeyInput.value = currentSettings.customProxyApiKey || "";
    if (shouldUpdate(customProxyModelIdInput)) customProxyModelIdInput.value = currentSettings.customProxyModelId || "";

    if (shouldUpdate(gatewayBaseUrlInput)) gatewayBaseUrlInput.value = currentSettings.gatewayBaseUrl || "";
    if (shouldUpdate(gatewayFallbackBaseUrlInput)) gatewayFallbackBaseUrlInput.value = currentSettings.gatewayFallbackBaseUrl || "";
    if (shouldUpdate(gatewayTokenInput)) gatewayTokenInput.value = currentSettings.gatewayToken || "";
    if (shouldUpdate(gatewayTranslateModelInput)) gatewayTranslateModelInput.value = currentSettings.gatewayTranslateModel || "gemini-3.5-flash-lite";
    if (shouldUpdate(gatewaySpeechModelInput)) gatewaySpeechModelInput.value = currentSettings.gatewaySpeechModel || "minimax-speech-turbo";
    if (shouldUpdate(gatewaySttModelInput)) gatewaySttModelInput.value = currentSettings.gatewaySttModel || "whisper-v3-turbo";

    if (shouldUpdate(captionTtsProviderInput)) captionTtsProviderInput.value = currentSettings.captionTtsProvider || "off";
    if (shouldUpdate(browserVoiceInput) && currentSettings.standardVoice) browserVoiceInput.value = currentSettings.standardVoice;
    if (shouldUpdate(customTtsPresetInput)) customTtsPresetInput.value = currentSettings.customTtsPreset || "custom";
    if (shouldUpdate(customTtsBaseUrlInput)) customTtsBaseUrlInput.value = currentSettings.customTtsBaseUrl || "";
    if (shouldUpdate(customTtsVoiceIdInput)) customTtsVoiceIdInput.value = currentSettings.customTtsVoiceId || "";
    if (shouldUpdate(customTtsModelIdInput)) customTtsModelIdInput.value = currentSettings.customTtsModelId || "";
    if (shouldUpdate(customTtsApiKeyInput)) customTtsApiKeyInput.value = currentSettings.customTtsApiKey || "";

    if (shouldUpdate(autoStartInput)) autoStartInput.checked = !!currentSettings.autoStart;
    if (shouldUpdate(smartSkipNativeInput)) smartSkipNativeInput.checked = !!currentSettings.smartSkipNative;
    if (shouldUpdate(autoPauseOnHoverInput)) autoPauseOnHoverInput.checked = !!currentSettings.autoPauseOnHover;
    if (shouldUpdate(bufferedPlaybackInput)) {
      bufferedPlaybackInput.checked = currentSettings.bufferedPlayback !== false;
    }
    if (shouldUpdate(gatewayStreamingInput)) {
      gatewayStreamingInput.checked = currentSettings.gatewayStreaming !== false;
    }
    if (shouldUpdate(navHotkeysInput)) navHotkeysInput.checked = !!currentSettings.navHotkeys;
    if (shouldUpdate(ttsSpeedModeInput)) ttsSpeedModeInput.value = currentSettings.ttsSpeedMode || "auto";
    if (shouldUpdate(ttsSpeedInput)) ttsSpeedInput.value = currentSettings.ttsSpeed ?? 1;
    updateSpeechTimingVisibility();

    if (shouldUpdate(voiceVolumeInput)) {
      voiceVolumeInput.value = currentSettings.voiceVolume ?? 100;
      if (voiceVolumeVal) voiceVolumeVal.textContent = `${voiceVolumeInput.value}%`;
    }
    if (shouldUpdate(originalVolumeInput)) {
      originalVolumeInput.value = currentSettings.originalVolume ?? 18;
      if (originalVolumeVal) originalVolumeVal.textContent = `${originalVolumeInput.value}%`;
    }
    if (shouldUpdate(muteOriginalInput)) muteOriginalInput.checked = !!currentSettings.muteOriginal;

    if (shouldUpdate(fontSizeInput)) {
      fontSizeInput.value = currentSettings.fontSize ?? 22;
      if (fontSizeVal) fontSizeVal.textContent = `${fontSizeInput.value}px`;
    }
    if (shouldUpdate(bottomOffsetInput)) {
      bottomOffsetInput.value = currentSettings.bottomOffset ?? 14;
      if (bottomOffsetVal) bottomOffsetVal.textContent = `${bottomOffsetInput.value}%`;
    }
    if (shouldUpdate(layoutPresetInput)) layoutPresetInput.value = currentSettings.layoutPreset || "stacked";
    if (shouldUpdate(highContrastInput)) highContrastInput.checked = !!currentSettings.highContrast;

    if (shouldUpdate(subtitleOrderInput)) subtitleOrderInput.value = currentSettings.subtitleOrder || "translation-top";
    if (shouldUpdate(subShadowStyleInput)) subShadowStyleInput.value = currentSettings.subShadowStyle || "drop-shadow";
    if (shouldUpdate(subBackgroundOpacityInput)) {
      subBackgroundOpacityInput.value = currentSettings.subBackgroundOpacity ?? 75;
      if (subBackgroundOpacityVal) subBackgroundOpacityVal.textContent = `${subBackgroundOpacityInput.value}%`;
    }
  }

  if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local") {
        let changed = false;
        for (const [key, change] of Object.entries(changes)) {
          if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
          if (currentSettings[key] !== change.newValue) {
            currentSettings[key] = change.newValue;
            changed = true;
          }
        }
        if (changed) {
          const activeId = document.activeElement?.id || null;
          populateInputs(activeId);
          updatePreview();
          updateTtsSectionsVisibility();
        }
      }
    });
  }

  // 5. Save Settings to Storage
  async function saveImmediately() {
    clearTimeout(saveDebounceTimer);
    readInputs();
    updatePreview();
    updateTtsSectionsVisibility();
    try {
      await STORAGE.set(currentSettings);
      showToast();
      try {
        chrome.runtime?.sendMessage?.({
          type: "UPDATE_SETTINGS",
          settings: currentSettings,
        });
      } catch {}
    } catch (err) {
      console.error("保存设置失败：", err);
    }
  }

  function scheduleSave() {
    readInputs();
    updatePreview();
    updateTtsSectionsVisibility();
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(async () => {
      try {
        await STORAGE.set(currentSettings);
        showToast();
        try {
          chrome.runtime?.sendMessage?.({
            type: "UPDATE_SETTINGS",
            settings: currentSettings,
          });
        } catch {}
      } catch (err) {
        console.error("保存设置失败：", err);
      }
    }, 150);
  }

  function readInputs() {
    if (tierInput) currentSettings.tier = tierInput.value;
    if (translateProviderInput) currentSettings.translateProvider = translateProviderInput.value;
    if (targetLanguageInput) currentSettings.targetLanguage = targetLanguageInput.value;
    if (translationContextInput) currentSettings.translationContext = translationContextInput.value.trim();
    if (geminiKeyInput) currentSettings.geminiKey = geminiKeyInput.value.trim();
    if (geminiModelInput) currentSettings.geminiModel = geminiModelInput.value;
    if (openaiKeyInput) currentSettings.openaiKey = openaiKeyInput.value.trim();
    if (openaiModelInput) currentSettings.openaiModel = openaiModelInput.value;
    if (groqApiKeyInput) currentSettings.groqApiKey = groqApiKeyInput.value.trim();
    if (sonioxApiKeyInput) currentSettings.sonioxApiKey = sonioxApiKeyInput.value.trim();
    if (kymaKeyInput) currentSettings.kymaKey = kymaKeyInput.value.trim();
    if (customProxyBaseUrlInput) currentSettings.customProxyBaseUrl = customProxyBaseUrlInput.value.trim();
    if (customProxyApiKeyInput) currentSettings.customProxyApiKey = customProxyApiKeyInput.value.trim();
    if (customProxyModelIdInput) currentSettings.customProxyModelId = customProxyModelIdInput.value.trim();

    if (gatewayBaseUrlInput) currentSettings.gatewayBaseUrl = gatewayBaseUrlInput.value.trim().replace(/\/+$/, "");
    if (gatewayFallbackBaseUrlInput) currentSettings.gatewayFallbackBaseUrl = gatewayFallbackBaseUrlInput.value.trim().replace(/\/+$/, "");
    if (gatewayTokenInput) currentSettings.gatewayToken = gatewayTokenInput.value.trim();
    if (gatewayTranslateModelInput) currentSettings.gatewayTranslateModel = gatewayTranslateModelInput.value.trim();
    if (gatewaySpeechModelInput) currentSettings.gatewaySpeechModel = gatewaySpeechModelInput.value.trim();
    if (gatewaySttModelInput) currentSettings.gatewaySttModel = gatewaySttModelInput.value.trim();

    // The self-hosted gateway speaks the OpenAI chat protocol, so it can also
    // serve caption translation. When the user points the caption translator at
    // "自定义 AI 网关" and has only filled in the gateway fields, mirror the
    // gateway URL / token / model over so the translator finds a usable target.
    if (currentSettings.translateProvider === "custom-gateway") {
      if (!currentSettings.customProxyBaseUrl && currentSettings.gatewayBaseUrl) {
        currentSettings.customProxyBaseUrl = currentSettings.gatewayBaseUrl;
      }
      if (!currentSettings.customProxyApiKey && currentSettings.gatewayToken) {
        currentSettings.customProxyApiKey = currentSettings.gatewayToken;
      }
      if (!currentSettings.customProxyModelId && currentSettings.gatewayTranslateModel) {
        currentSettings.customProxyModelId = currentSettings.gatewayTranslateModel;
      }
    }

    if (captionTtsProviderInput) currentSettings.captionTtsProvider = captionTtsProviderInput.value;
    if (browserVoiceInput) currentSettings.standardVoice = browserVoiceInput.value;
    if (customTtsPresetInput) currentSettings.customTtsPreset = customTtsPresetInput.value;
    if (customTtsBaseUrlInput) currentSettings.customTtsBaseUrl = customTtsBaseUrlInput.value.trim();
    if (customTtsVoiceIdInput) currentSettings.customTtsVoiceId = customTtsVoiceIdInput.value.trim();
    if (customTtsModelIdInput) currentSettings.customTtsModelId = customTtsModelIdInput.value.trim();
    if (customTtsApiKeyInput) currentSettings.customTtsApiKey = customTtsApiKeyInput.value.trim();

    if (autoStartInput) currentSettings.autoStart = autoStartInput.checked;
    if (smartSkipNativeInput) currentSettings.smartSkipNative = smartSkipNativeInput.checked;
    if (autoPauseOnHoverInput) currentSettings.autoPauseOnHover = autoPauseOnHoverInput.checked;
    if (bufferedPlaybackInput) currentSettings.bufferedPlayback = bufferedPlaybackInput.checked;
    if (gatewayStreamingInput) currentSettings.gatewayStreaming = gatewayStreamingInput.checked;
    if (navHotkeysInput) currentSettings.navHotkeys = navHotkeysInput.checked;
    if (ttsSpeedModeInput) currentSettings.ttsSpeedMode = ttsSpeedModeInput.value;
    if (ttsSpeedInput) currentSettings.ttsSpeed = Number(ttsSpeedInput.value);

    if (voiceVolumeInput) {
      currentSettings.voiceVolume = Number(voiceVolumeInput.value);
      if (voiceVolumeVal) voiceVolumeVal.textContent = `${currentSettings.voiceVolume}%`;
    }
    if (originalVolumeInput) {
      currentSettings.originalVolume = Number(originalVolumeInput.value);
      if (originalVolumeVal) originalVolumeVal.textContent = `${currentSettings.originalVolume}%`;
    }
    if (muteOriginalInput) currentSettings.muteOriginal = muteOriginalInput.checked;

    if (fontSizeInput) {
      currentSettings.fontSize = Number(fontSizeInput.value);
      if (fontSizeVal) fontSizeVal.textContent = `${currentSettings.fontSize}px`;
    }
    if (bottomOffsetInput) {
      currentSettings.bottomOffset = Number(bottomOffsetInput.value);
      if (bottomOffsetVal) bottomOffsetVal.textContent = `${currentSettings.bottomOffset}%`;
    }
    if (layoutPresetInput) currentSettings.layoutPreset = layoutPresetInput.value;
    if (highContrastInput) currentSettings.highContrast = highContrastInput.checked;

    if (subtitleOrderInput) currentSettings.subtitleOrder = subtitleOrderInput.value;
    if (subShadowStyleInput) currentSettings.subShadowStyle = subShadowStyleInput.value;
    if (subBackgroundOpacityInput) {
      currentSettings.subBackgroundOpacity = Number(subBackgroundOpacityInput.value);
      if (subBackgroundOpacityVal) subBackgroundOpacityVal.textContent = `${currentSettings.subBackgroundOpacity}%`;
    }
  }

  function showToast() {
    if (!saveToast) return;
    saveToast.classList.add("is-visible");
    setTimeout(() => saveToast.classList.remove("is-visible"), 1800);
  }

  // 6. Update Subtitle Preview
  function updatePreview() {
    if (!previewSubBox) return;
    previewSubBox.style.setProperty("--lumeo-caption-font-size", `${currentSettings.fontSize}px`);
    previewSubBox.style.setProperty("--lumeo-caption-bottom-offset", `${currentSettings.bottomOffset}%`);
    previewSubBox.style.fontSize = `${currentSettings.fontSize}px`;
    previewSubBox.style.bottom = `${currentSettings.bottomOffset}%`;
    previewSubBox.style.setProperty("--lumeo-sub-bg-opacity", String((currentSettings.subBackgroundOpacity ?? 75) / 100));

    // Shadow style classes
    previewSubBox.classList.remove("lumeo-shadow-none", "lumeo-shadow-drop-shadow", "lumeo-shadow-raised", "lumeo-shadow-depressed", "lumeo-shadow-outline");
    let shadow = currentSettings.subShadowStyle || "drop-shadow";
    if (shadow === "glow") shadow = "drop-shadow";
    if (shadow === "box") shadow = "outline";
    previewSubBox.classList.add(`lumeo-shadow-${shadow}`);

    previewSubBox.classList.toggle("high-contrast", !!currentSettings.highContrast);

    // Subtitle Order
    if (currentSettings.subtitleOrder === "source-top") {
      previewSubBox.classList.add("lumeo-order-source-top");
      if (previewSubSource && previewSubTranslated && previewSubSource.nextElementSibling !== previewSubTranslated) {
        previewSubBox.insertBefore(previewSubSource, previewSubTranslated);
      }
    } else {
      previewSubBox.classList.remove("lumeo-order-source-top");
      if (previewSubTranslated && previewSubSource && previewSubTranslated.nextElementSibling !== previewSubSource) {
        previewSubBox.insertBefore(previewSubTranslated, previewSubSource);
      }
    }

    const preset = currentSettings.layoutPreset;
    if (preset === "translated-only") {
      if (previewSubTranslated) previewSubTranslated.style.display = "block";
      if (previewSubSource) previewSubSource.style.display = "none";
    } else if (preset === "source-only") {
      if (previewSubTranslated) previewSubTranslated.style.display = "none";
      if (previewSubSource) previewSubSource.style.display = "block";
    } else {
      if (previewSubTranslated) previewSubTranslated.style.display = "block";
      if (previewSubSource) previewSubSource.style.display = "block";
    }
  }

  // 7. Input Listeners
  const allInputs = [
    tierInput,
    translateProviderInput, targetLanguageInput, translationContextInput,
    geminiKeyInput, geminiModelInput,
    openaiKeyInput, openaiModelInput,
    groqApiKeyInput, sonioxApiKeyInput, kymaKeyInput,
    customProxyBaseUrlInput, customProxyApiKeyInput, customProxyModelIdInput,
    gatewayBaseUrlInput, gatewayTokenInput, gatewayTranslateModelInput,
    gatewaySpeechModelInput, gatewaySttModelInput,
    captionTtsProviderInput, browserVoiceInput,
    customTtsPresetInput, customTtsBaseUrlInput, customTtsVoiceIdInput, customTtsApiKeyInput, customTtsModelIdInput,
    voiceVolumeInput, originalVolumeInput, muteOriginalInput,
    fontSizeInput, bottomOffsetInput, layoutPresetInput, highContrastInput,
    subtitleOrderInput, subShadowStyleInput, subBackgroundOpacityInput,
    autoStartInput, smartSkipNativeInput, autoPauseOnHoverInput, navHotkeysInput, bufferedPlaybackInput,
    gatewayStreamingInput,
    ttsSpeedModeInput, ttsSpeedInput
  ];

  allInputs.forEach((input) => {
    if (!input) return;
    input.addEventListener("input", scheduleSave);
    input.addEventListener("change", () => {
      if (input === targetLanguageInput) {
        readInputs();
        populateBrowserVoices();
      }
      saveImmediately();
    });
  });

  ttsSpeedModeInput?.addEventListener("change", updateSpeechTimingVisibility);
  ttsSpeedInput?.addEventListener("input", updateSpeechTimingVisibility);
  customTtsPresetInput?.addEventListener("change", applyCustomTtsPreset);

  [
    [customProxyBaseUrlInput, "自定义 AI 网关"],
    [customTtsBaseUrlInput, "自定义语音引擎"],
  ].forEach(([input, label]) => {
    input?.addEventListener("change", async () => {
      const value = input.value.trim();
      if (!value) return;
      try {
        await ensureEndpointAccess(value, label);
      } catch (err) {
        alert(err.message);
      }
    });
  });

  function sendLiveVolumeUpdate() {
    const isMuted = !!muteOriginalInput?.checked;
    const origVol = isMuted ? 0 : (originalVolumeInput ? Number(originalVolumeInput.value) : 18);
    const voiceVol = voiceVolumeInput ? Number(voiceVolumeInput.value) : 100;
    try {
      chrome.runtime?.sendMessage?.({
        type: "UPDATE_VOLUME",
        originalVolume: origVol,
        voiceVolume: voiceVol,
      });
    } catch {}
  }

  voiceVolumeInput?.addEventListener("input", sendLiveVolumeUpdate);
  originalVolumeInput?.addEventListener("input", sendLiveVolumeUpdate);
  muteOriginalInput?.addEventListener("change", sendLiveVolumeUpdate);

  // Reset Subtitle Position Button
  btnResetPosition?.addEventListener("click", async () => {
    try {
      localStorage.removeItem("lumeoSubPosition");
      await STORAGE.remove("lumeoSubPosition");
    } catch {}
    if (bottomOffsetInput) bottomOffsetInput.value = 14;
    if (bottomOffsetVal) bottomOffsetVal.textContent = "14%";
    currentSettings.bottomOffset = 14;
    scheduleSave();
    showToast();
  });

  // 8. Eye Toggle Buttons
  document.querySelectorAll(".btn-eye").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.target;
      const targetInput = document.getElementById(targetId);
      if (!targetInput) return;
      if (targetInput.type === "password") {
        targetInput.type = "text";
        btn.textContent = "🙈";
      } else {
        targetInput.type = "password";
        btn.textContent = "👁";
      }
    });
  });

  // 9. Test API Key / Voice Buttons
  document.querySelectorAll(".btn-test").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const provider = btn.dataset.test;
      const prevText = btn.textContent;
      btn.textContent = "正在测试...";
      btn.disabled = true;

      try {
        let msg = "";
        if (provider === "gemini") {
          const key = geminiKeyInput.value.trim();
          if (!key) throw new Error("请输入 Gemini API 密钥");
          const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
            headers: { "x-goog-api-key": key },
          });
          if (res.ok) { msg = "Gemini API 密钥有效！"; }
          else { msg = `返回错误 ${res.status}：请检查密钥或权限。`; }
        } else if (provider === "openai") {
          const key = openaiKeyInput.value.trim();
          if (!key) throw new Error("请输入 OpenAI API 密钥");
          const res = await fetch("https://api.openai.com/v1/models", {
            headers: { Authorization: `Bearer ${key}` }
          });
          if (res.ok) { msg = "OpenAI API 密钥有效！"; }
          else { msg = `返回错误 ${res.status}：密钥无效。`; }
        } else if (provider === "groq") {
          const key = groqApiKeyInput.value.trim();
          if (!key) throw new Error("请输入 Groq API 密钥");
          const res = await fetch("https://api.groq.com/openai/v1/models", {
            headers: { Authorization: `Bearer ${key}` }
          });
          if (res.ok) { msg = "Groq API 密钥有效！"; }
          else { msg = `返回错误 ${res.status}`; }
        } else if (provider === "custom-gateway") {
          const key = customProxyApiKeyInput.value.trim();
          const base = customProxyBaseUrlInput.value.trim().replace(/\/+$/, "");
          if (!base) throw new Error("接口地址为必填项，请输入你的自定义 AI 网关地址。");
          if (!key) throw new Error("请输入自定义 AI 网关的 API 密钥");
          await ensureEndpointAccess(base, "自定义 AI 网关");
          const url = base.endsWith("/models") ? base : `${base}/models`;
          const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
          if (res.ok) { msg = "自定义 AI 网关连接成功！"; }
          else { msg = `网关返回错误 ${res.status}：请检查接口地址或 API 密钥。`; }
        } else if (provider === "gateway") {
          const base = gatewayBaseUrlInput.value.trim().replace(/\/+$/, "");
          if (!base) throw new Error("请输入你的网关地址");
          const token = gatewayTokenInput.value.trim();
          const headers = token ? { Authorization: `Bearer ${token}` } : {};
          await ensureEndpointAccess(base, "自建网关");
          const health = base.endsWith("/health") ? base : `${base.replace(/\/v1$/, "")}/health`;
          const res = await fetch(health, { headers });
          if (!res.ok) {
            msg = `网关返回错误 ${res.status}：容器是否在运行？`;
          } else {
            let voices = [];
            try {
              const vres = await fetch(`${base}/voices`, { headers });
              if (vres.ok) {
                const data = await vres.json();
                voices = Array.isArray(data) ? data : (data?.voices || []);
              }
            } catch {}
            // The gateway sends {id, name}; fall back to the raw id when a
            // different gateway only sends strings.
            const voiceNames = voices.map((v) => (
              Array.isArray(v) ? v[0] : (v.name || v.label || v.id || v)
            ));
            msg = voices.length
              ? `网关已连通，共 ${voices.length} 个音色：${voiceNames.join("、")}`
              : "网关已连通，但服务器上还没有语音片段。";
          }
        } else if (provider === "gateway-ask") {
          // The gateway says which addresses can reach it.
          //
          // The user does not know which machine the gateway is on, and
          // asking a person about it is a bad way to find out. The
          // gateway knows, and it says so.
          const base = gatewayBaseUrlInput.value.trim().replace(/\/+$/, "");
          if (!base) throw new Error("请先填写主网关地址");
          const token = gatewayTokenInput.value.trim();
          const headers = token ? { Authorization: `Bearer ${token}` } : {};
          const health = base.endsWith("/health") ? base : `${base.replace(/\/v1$/, "")}/health`;
          const res = await fetch(health, { headers, cache: "no-store" });
          if (!res.ok) throw new Error(`网关返回 ${res.status}`);
          const body = await res.json().catch(() => ({}));
          const addresses = Array.isArray(body?.reachable_at) ? body.reachable_at : [];
          if (!addresses.length) {
            throw new Error("网关没有说哪些地址能走到它");
          }
          // The one that is already in the box is not news.
          const fresh = addresses.filter((a) => a && a !== base);
          if (!fresh.length) {
            msg = `网关说能走到它的地址是：${addresses.join("、")}（跟主地址一样）`;
          } else {
          // The gateway says which addresses exist. It does not say which
          // of them can be reached from here: it answers the question by
          // the network it sees the caller in, and a request that came
          // through the tunnel looks like it came from the tunnel.
          //
          // So each address is asked, and the one that answers is the one
          // that is put in the box. An address that is out of reach is
          // said out loud, because it is in the list and it looks usable.
          const reachable = [];
          const silent = [];
          for (const address of fresh) {
            const outcome = await window.LumeoAudioUtils?.askAnAddress?.(address, headers)
              || { answers: false, why: "问不了" };
            if (outcome.answers) reachable.push(address);
            else silent.push(`${address}（${outcome.why}）`);
          }
          if (reachable.length) {
            gatewayFallbackBaseUrlInput.value = reachable[0];
            msg = `在你这里能连上的网关地址是：${reachable.join("、")}，已经填进备用地址。`
              + (silent.length ? ` 连不上的：${silent.join("、")}。` : "")
              + "点「测速」看看哪条更快。";
          } else {
            msg = `网关给的地址在这里一个都连不上：${silent.join("、")}。`
              + "这说明它们在别的网络里 —— 留在主地址上就好。";
          }
          }
        } else if (provider === "gateway-fallback") {
          // The two addresses of the gateway are asked at the same time,
          // and the quicker one is the one that will be used.
          const first = gatewayBaseUrlInput.value.trim().replace(/\/+$/, "");
          const second = gatewayFallbackBaseUrlInput.value.trim().replace(/\/+$/, "");
          if (!first) throw new Error("请先填写主网关地址");
          if (!second) throw new Error("请填写备用地址");
          const token = gatewayTokenInput.value.trim();
          const headers = token ? { Authorization: `Bearer ${token}` } : {};
          const time = async (base) => {
            const health = base.endsWith("/health") ? base : `${base.replace(/\/v1$/, "")}/health`;
            const started = Date.now();
            const res = await fetch(health, { headers, cache: "no-store" });
            if (!res.ok) throw new Error(`${base} 返回 ${res.status}`);
            return Date.now() - started;
          };
          const [a, b] = await Promise.all([
            time(first).catch(() => null),
            time(second).catch(() => null),
          ]);
          if (a == null && b == null) throw new Error("两个地址都没有应答");
          if (a == null) msg = `只有备用地址通（${b} 毫秒），主地址不通。`;
          else if (b == null) msg = `只有主地址通（${a} 毫秒），备用地址不通。`;
          else if (a === b) msg = `两个地址一样快（${a} 毫秒）。`;
          else msg = a < b
            ? `主地址更快（${a} 毫秒 vs ${b} 毫秒），会用主地址。`
            : `备用地址更快（${b} 毫秒 vs ${a} 毫秒），会用备用地址。`;
        } else if (provider === "custom-tts") {
          const key = customTtsApiKeyInput.value.trim();
          const voiceId = customTtsVoiceIdInput.value.trim();
          const base = customTtsBaseUrlInput.value.trim().replace(/\/+$/, "");
          if (!base) throw new Error("接口地址为必填项，请输入你的自定义语音网关地址。");
          if (!voiceId) throw new Error("请输入音色 ID");
          await ensureEndpointAccess(base, "自定义语音引擎");
          if (base.includes("elevenlabs")) {
            if (!key) throw new Error("请输入你的 ElevenLabs API 密钥");
            const url = `${base}/text-to-speech/${encodeURIComponent(voiceId)}`;
            const voiceModelId = customTtsModelIdInput?.value?.trim() || "eleven_turbo_v2_5";
            const res = await fetch(url, {
              method: "POST",
              headers: { "xi-api-key": key, "Content-Type": "application/json" },
              body: JSON.stringify({ text: "你好！这是你在 Lumeo 中的自定义语音测试。", model_id: voiceModelId }),
            });
            if (res.ok) {
              const blob = await res.blob();
              const audio = new Audio(URL.createObjectURL(blob));
              audio.play().catch(() => {});
              msg = "语音合成并播放成功！";
            } else {
              msg = `语音引擎返回错误 ${res.status}：请检查音色 ID 或 API 密钥。`;
            }
          } else {
            const url = base.endsWith("/audio/speech") ? base : `${base}/audio/speech`;
            const res = await fetch(url, {
              method: "POST",
              headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
              body: JSON.stringify({ model: "tts-1", voice: voiceId, input: "你好！这是你在 Lumeo 中的自定义语音测试。" }),
            });
            if (res.ok) {
              const blob = await res.blob();
              const audio = new Audio(URL.createObjectURL(blob));
              audio.play().catch(() => {});
              msg = "语音合成并播放成功！";
            } else {
              msg = `语音引擎返回状态 ${res.status}`;
            }
          }
        }
        alert(msg);
      } catch (err) {
        alert(err.message || "测试失败。");
      } finally {
        btn.textContent = prevText;
        btn.disabled = false;
      }
    });
  });

  // Fetch Voices from ElevenLabs / Custom TTS
  btnFetchCustomTtsVoices?.addEventListener("click", async () => {
    const key = customTtsApiKeyInput?.value?.trim();
    if (!key) {
      alert("请先输入 ElevenLabs API 密钥再获取音色。");
      return;
    }
    const origText = btnFetchCustomTtsVoices.textContent;
    btnFetchCustomTtsVoices.textContent = "⏳ Fetching...";
    btnFetchCustomTtsVoices.disabled = true;
    try {
      const base = (customTtsBaseUrlInput?.value?.trim() || "https://api.elevenlabs.io/v1").replace(/\/+$/, "");
      await ensureEndpointAccess(base, "自定义语音引擎");
      const res = await fetch(`${base}/voices`, {
        headers: { "xi-api-key": key },
      });
      if (!res.ok) {
        throw new Error(`ElevenLabs 返回错误 ${res.status}：请检查 API 密钥或接口地址。`);
      }
      const data = await res.json();
      const voices = data?.voices || [];
      if (!voices.length) {
        alert("你的 ElevenLabs 账户里没有找到任何音色。");
        return;
      }
      if (customTtsVoiceSelect) {
        customTtsVoiceSelect.replaceChildren();
        const defOpt = document.createElement("option");
        defOpt.value = "";
        defOpt.textContent = `-- Choose from ${voices.length} voices in your account --`;
        customTtsVoiceSelect.appendChild(defOpt);

        voices.forEach((v) => {
          const opt = document.createElement("option");
          opt.value = v.voice_id;
          const desc = v.category ? ` [${v.category}]` : "";
          opt.textContent = `${v.name}${desc} (${v.voice_id.slice(0, 8)}...)`;
          customTtsVoiceSelect.appendChild(opt);
        });

        const manualOpt = document.createElement("option");
        manualOpt.value = "__manual__";
        manualOpt.textContent = "✏️ Enter custom Voice ID manually...";
        customTtsVoiceSelect.appendChild(manualOpt);

        customTtsVoiceSelect.style.display = "block";
      }
      alert(`Successfully loaded ${voices.length} voices from your account! Select a voice from the dropdown.`);
    } catch (err) {
      alert(err.message || "获取音色失败。");
    } finally {
      btnFetchCustomTtsVoices.textContent = origText;
      btnFetchCustomTtsVoices.disabled = false;
    }
  });

  customTtsVoiceSelect?.addEventListener("change", () => {
    const selected = customTtsVoiceSelect.value;
    if (selected && selected !== "__manual__") {
      if (customTtsVoiceIdInput) {
        customTtsVoiceIdInput.value = selected;
        scheduleSave();
      }
    }
  });

  // 10. Cache & Export Tools
  btnClearCache?.addEventListener("click", async () => {
    try {
      localStorage.removeItem("lumeoCaptionCacheV1");
      await STORAGE.remove("lumeoCaptionCacheV1");
      if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ action: "captionCacheClear" }, () => {});
      }
      cacheStatusMsg.textContent = "字幕缓存已清除！";
      setTimeout(() => cacheStatusMsg.textContent = "", 3000);
    } catch {
      cacheStatusMsg.textContent = "清除缓存失败。";
    }
  });

  btnExportSrt?.addEventListener("click", async () => {
    try {
      const stored = await STORAGE.get("lumeoCaptionCacheV1");
      const cache = stored?.lumeoCaptionCacheV1 || {};
      const entries = cache.entries || {};
      const keys = Object.keys(entries);
      if (!keys.length) {
        cacheStatusMsg.textContent = "没有可导出的缓存字幕。";
        setTimeout(() => cacheStatusMsg.textContent = "", 3000);
        return;
      }
      let srtContent = "";
      let index = 1;
      const formatTime = (sec) => {
        const totalMs = Math.round((Number(sec) || 0) * 1000);
        const h = Math.floor(totalMs / 3600000).toString().padStart(2, "0");
        const m = Math.floor((totalMs % 3600000) / 60000).toString().padStart(2, "0");
        const s = Math.floor((totalMs % 60000) / 1000).toString().padStart(2, "0");
        const ms = (totalMs % 1000).toString().padStart(3, "0");
        return `${h}:${m}:${s},${ms}`;
      };
      for (const k of keys) {
        const entry = entries[k];
        if (!entry) continue;
        const cuesList = Array.isArray(entry.cues) ? entry.cues : (entry.text ? [entry] : []);
        for (const cue of cuesList) {
          const text = cue.translated || cue.text || "";
          if (!text) continue;
          const start = cue.start != null ? cue.start : (index - 1) * 3;
          const end = cue.end != null ? cue.end : (index * 3);
          srtContent += `${index}\n${formatTime(start)} --> ${formatTime(end)}\n${text}\n\n`;
          index++;
        }
      }
      const blob = new Blob([srtContent], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `lumeo-subtitles-${Date.now()}.srt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      cacheStatusMsg.textContent = `Exported ${index - 1} subtitle cues!`;
      setTimeout(() => cacheStatusMsg.textContent = "", 3000);
    } catch (err) {
      cacheStatusMsg.textContent = "导出出错：" + (err.message || String(err));
    }
  });

  btnResetAll?.addEventListener("click", async () => {
    if (!confirm("确定要把所有设置恢复为默认值吗？")) return;
    try {
      await STORAGE.clear();
      localStorage.clear();
      currentSettings = { ...DEFAULT_SETTINGS };
      populateInputs();
      updatePreview();
      updateTtsSectionsVisibility();
      alert("所有设置已恢复为默认值！");
    } catch (err) {
      alert("出错：" + err.message);
    }
  });

  // 11. Dynamic Shortcut Display & Config Button
  if (typeof chrome !== "undefined" && chrome.commands?.getAll) {
    chrome.commands.getAll((commands) => {
      const toggleCmd = commands?.find((c) => c.name === "_execute_action" || c.name === "toggle-overlay");
      if (toggleCmd?.shortcut) {
        const el = document.getElementById("shortcutToggle");
        if (el) el.textContent = toggleCmd.shortcut;
      }
    });
  }

  btnConfigureShortcuts?.addEventListener("click", () => {
    if (typeof chrome !== "undefined" && chrome.tabs?.create) {
      chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
    }
  });

  // 12. 2-way live sync via chrome.storage.onChanged
  if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      let hasChanges = false;
      for (const [key, change] of Object.entries(changes)) {
        if (key in DEFAULT_SETTINGS && currentSettings[key] !== change.newValue) {
          currentSettings[key] = change.newValue;
          hasChanges = true;
        }
      }
      if (hasChanges) {
        populateInputs();
        updatePreview();
        updateTtsSectionsVisibility();
      }
    });
  }

  // Init
  loadSettings();
})();
