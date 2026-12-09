(() => {
  "use strict";

  if (globalThis.LumeoProviders?.__loaded) return;

  const providers = Object.freeze({
    none: {
      id: "none",
      label: "无",
      slot: "stt",
      group: "兜底",
      keyFields: [],
      modes: ["caption"],
      status: "available",
      noKey: true,
      description: "当 YouTube 没有字幕时，不使用实时语音识别兜底。",
    },
    ttsOff: {
      id: "off",
      label: "关闭",
      slot: "tts",
      group: "字幕朗读",
      keyFields: [],
      modes: ["caption"],
      status: "available",
      noKey: true,
      description: "只显示文字字幕，不朗读字幕内容。",
    },
    browserTts: {
      id: "browser",
      label: "浏览器 TTS",
      slot: "tts",
      group: "字幕朗读",
      keyFields: [],
      modes: ["caption"],
      status: "available",
      noKey: true,
      description: "使用本机 Chrome 的 speechSynthesis 语音。",
    },
    googleFree: {
      id: "google-free",
      label: "Google 免费",
      slot: "translator",
      group: "翻译",
      keyFields: [],
      modes: ["caption"],
      status: "available",
      noKey: true,
      free: true,
      description: "当 YouTube 提供字幕时的默认免密钥字幕翻译。",
    },
    gemini: {
      id: "gemini",
      label: "Gemini",
      slot: "translator",
      group: "翻译",
      keyFields: ["geminiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://aistudio.google.com/app/apikey",
      description: "免费额度友好，适合自带密钥的字幕翻译。",
      models: [
        { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
        { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash Lite" },
      ],
    },
    openrouter: {
      id: "openrouter",
      label: "OpenRouter",
      slot: "translator",
      group: "翻译",
      keyFields: ["openRouterKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://openrouter.ai/keys",
      description: "OpenRouter 自动路由，或使用你指定的 OpenRouter 模型。",
      models: [
        { id: "openrouter/free", name: "OpenRouter 免费版（默认）" },
        { id: "openrouter/auto", name: "OpenRouter Auto" },
      ],
    },
    groq: {
      id: "groq",
      label: "Groq",
      slot: "translator",
      group: "翻译",
      keyFields: ["groqApiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://console.groq.com/keys",
      description: "通过 Groq 聊天模型实现快速的自带密钥字幕翻译。",
      models: [
        { id: "openai/gpt-oss-120b", name: "GPT OSS 120B" },
        { id: "openai/gpt-oss-20b", name: "GPT OSS 20B" },
      ],
    },
    openai: {
      id: "openai",
      label: "OpenAI",
      slot: "translator",
      group: "翻译",
      keyFields: ["openaiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://platform.openai.com/api-keys",
      description: "自带密钥的字幕翻译。",
      models: [
        { id: "gpt-4o-mini", name: "GPT-4o Mini" },
        { id: "gpt-4o", name: "GPT-4o" },
      ],
    },
    googleCloud: {
      id: "google-cloud",
      label: "Google Cloud",
      slot: "translator",
      group: "翻译 / TTS",
      keyFields: ["googleCloudKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://console.cloud.google.com/apis/credentials",
      description: "Google Cloud 翻译与 Chirp3-HD 语音合成。",
    },
    googleCloudTts: {
      id: "google-cloud-tts",
      label: "Google Cloud TTS",
      slot: "tts",
      group: "字幕朗读",
      keyFields: ["googleCloudKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://console.cloud.google.com/apis/credentials",
      description: "用 Google Cloud TTS 朗读翻译后的字幕。",
    },
    openaiTts: {
      id: "openai-tts",
      label: "OpenAI TTS",
      slot: "tts",
      group: "字幕朗读",
      keyFields: ["openaiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://platform.openai.com/api-keys",
      description: "用 OpenAI TTS 朗读翻译后的字幕。",
    },
    libretranslate: {
      id: "libretranslate",
      label: "LibreTranslate",
      slot: "translator",
      group: "翻译",
      keyFields: ["libreTranslateUrl"],
      optionalKeyFields: ["libreTranslateKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://libretranslate.com",
      description: "官方托管或自建的翻译服务地址。",
    },
    customGateway: {
      id: "custom-gateway",
      label: "自定义 AI 网关",
      slot: "translator",
      group: "翻译",
      keyFields: ["customProxyApiKey"],
      optionalKeyFields: ["customProxyBaseUrl", "customProxyModelId"],
      modes: ["caption"],
      status: "available",
      description: "厂商无关的 AI 网关（OpenAI 兼容、DeepSeek、Ollama、LM Studio 或本地代理）。",
    },
    customVoiceEngine: {
      id: "custom-voice-engine",
      label: "自定义神经语音引擎",
      slot: "tts",
      group: "字幕朗读",
      keyFields: ["customTtsApiKey"],
      optionalKeyFields: ["customTtsBaseUrl", "customTtsVoiceId", "customTtsModelId"],
      modes: ["caption"],
      status: "available",
      description: "厂商无关的神经语音引擎，直接由自定义音色 ID 驱动。",
    },
    soniox: {
      id: "soniox",
      label: "Soniox",
      slot: "stt",
      group: "语音识别兜底",
      keyFields: ["sonioxApiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://soniox.com/console",
      fallbackFor: ["missing-caption-track"],
      description: "当 YouTube 没有可读字幕时，把标签页音频流式发送到 Soniox 实时语音识别。仅在需要服务商侧转写时使用。",
    },
    kyma: {
      id: "kyma",
      label: "Kyma 代理",
      slot: "dubPipeline",
      group: "配音",
      keyFields: ["kymaKey"],
      modes: ["standard"],
      status: "available",
      helpUrl: "https://kymaapi.com",
      description: "Kyma 标准通道：Whisper v3 Turbo 语音识别，Gemini 3.5 Flash-Lite 翻译，随后 MiniMax Speech Turbo 语音合成。与实时通道共用同一个 Kyma 密钥，但后端流程不同。",
    },
    selfHostedGateway: {
      id: "self-hosted-gateway",
      label: "自建网关",
      slot: "dubPipeline",
      group: "配音",
      keyFields: [],
      optionalKeyFields: ["gatewayToken", "gatewayBaseUrl"],
      modes: ["standard"],
      status: "available",
      description: "你自己的配音网关：本地 faster-whisper 负责语音识别，云端或本地 LLM 负责翻译，本地 IndexTTS-2.5 负责配音。把接口地址指向你的服务器即可。",
    },
    kymaRealtime: {
      id: "kyma-realtime",
      label: "Kyma WebRTC",
      slot: "realtimeBridge",
      group: "实时",
      keyFields: ["kymaKey"],
      modes: ["realtime"],
      status: "available",
      helpUrl: "https://kymaapi.com",
      description: "Kyma 实时通道：创建一个临时的 OpenAI Realtime WebRTC 会话，实现亚秒级配音。与标准通道共用同一个 Kyma 密钥，但改为流式传输实时音频而非分块处理。Kyma 暂时暂停了该服务，启动时会提示不可用。",
    },
    // Reserved keyFields support stable Options rendering and storage migrations.
    // Runtime key validation ignores providers with status "coming-soon".
    openaiDirectDub: {
      id: "openai-direct-dub",
      label: "OpenAI Whisper + TTS",
      slot: "dubPipeline",
      group: "配音",
      keyFields: ["openaiKey"],
      modes: ["standard"],
      status: "coming-soon",
      helpUrl: "https://platform.openai.com/api-keys",
      description: "规划中的自带密钥标准流程：Whisper 转写、模型翻译、OpenAI TTS。",
    },
    openaiRealtimeDirect: {
      id: "openai-realtime-direct",
      label: "OpenAI 直连实时",
      slot: "realtimeBridge",
      group: "实时",
      keyFields: ["openaiKey"],
      modes: ["realtime"],
      status: "coming-soon",
      helpUrl: "https://platform.openai.com/api-keys",
      description: "规划中的 OpenAI Realtime 直连通道，适合不想使用网关的用户。",
    },
    elevenLabsDub: {
      id: "elevenlabs-dubbing",
      label: "ElevenLabs 配音",
      slot: "dubPipeline",
      group: "配音",
      keyFields: ["elevenLabsKey"],
      modes: ["standard"],
      status: "coming-soon",
      helpUrl: "https://elevenlabs.io/app/settings/api-keys",
      description: "规划中的高质量仿声配音流程。",
    },
    elevenLabsTts: {
      id: "elevenlabs-tts",
      label: "ElevenLabs TTS",
      slot: "tts",
      group: "字幕朗读",
      keyFields: ["elevenLabsKey"],
      modes: ["caption"],
      status: "coming-soon",
      helpUrl: "https://elevenlabs.io/app/settings/api-keys",
      description: "规划中的高级 TTS，用于朗读翻译后的字幕。",
    },
    minimaxTts: {
      id: "minimax-tts",
      label: "MiniMax TTS",
      slot: "tts",
      group: "字幕朗读",
      keyFields: ["minimaxKey"],
      modes: ["caption"],
      status: "coming-soon",
      helpUrl: "https://platform.minimax.io/user-center/basic-information/interface-key",
      description: "规划中的 MiniMax 直连 TTS 服务商。",
    },
    replicateDub: {
      id: "replicate-dub",
      label: "Replicate",
      slot: "dubPipeline",
      group: "配音",
      keyFields: ["replicateKey"],
      modes: ["standard"],
      // Reserved only: no runtime direct Replicate path exists yet.
      status: "coming-soon",
      helpUrl: "https://replicate.com/account/api-tokens",
      description: "规划中的实验性配音通道，基于托管的开源模型。",
    },
    geminiLive: {
      id: "gemini-live",
      label: "Gemini Live",
      slot: "realtimeBridge",
      group: "实时",
      keyFields: ["geminiKey"],
      modes: ["realtime"],
      status: "coming-soon",
      helpUrl: "https://aistudio.google.com/app/apikey",
      description: "规划中的实时语音通道，待浏览器扩展流程稳定后推出。",
    },
    groqWhisper: {
      id: "groq-whisper",
      label: "Groq Whisper",
      slot: "stt",
      group: "语音识别兜底",
      keyFields: ["groqApiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://console.groq.com/keys",
      description: "当 YouTube 没有可读字幕时，把标签页音频分片上传到 Groq Whisper。通常比实时语音识别便宜。",
    },
    geminiStt: {
      id: "gemini-stt",
      label: "Gemini 音频识别（免费额度）",
      slot: "stt",
      group: "语音识别兜底",
      keyFields: ["geminiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://aistudio.google.com/app/apikey",
      description: "用 Gemini Flash 多模态音频转写标签页音频分片。免费额度（15 RPM）。",
    },
    openaiWhisper: {
      id: "openai-whisper",
      label: "OpenAI Whisper",
      slot: "stt",
      group: "语音识别兜底",
      keyFields: ["openaiKey"],
      modes: ["caption"],
      status: "available",
      helpUrl: "https://platform.openai.com/api-keys",
      description: "当 YouTube 没有可读字幕时，把标签页音频分片上传到 OpenAI Whisper-1。",
    },
    webSpeech: {
      id: "web-speech",
      label: "Web Speech API",
      slot: "stt",
      group: "语音识别兜底",
      keyFields: [],
      modes: ["caption"],
      status: "coming-soon",
      noKey: true,
      description: "实验性的浏览器语音识别兜底；语言支持取决于 Chrome 版本。",
    },
    huggingface: {
      id: "huggingface",
      label: "Hugging Face",
      slot: "translator",
      group: "高级",
      keyFields: ["huggingFaceToken"],
      modes: ["caption"],
      advanced: true,
      status: "coming-soon",
      helpUrl: "https://huggingface.co/settings/tokens",
      description: "预留的高级服务商选项。",
    },
  });

  const slotDefinitions = Object.freeze({
    translator: {
      id: "translator",
      label: "字幕翻译器",
      required: true,
      storageKey: "translateProvider",
      defaultProvider: "google-free",
      copy: "选择用于翻译 YouTube 字幕的模型服务商。",
    },
    stt: {
      id: "stt",
      label: "无字幕兜底",
      required: false,
      storageKey: "sttProvider",
      defaultProvider: "none",
      copy: "仅在 YouTube 没有任何字幕轨道时使用。",
    },
    tts: {
      id: "tts",
      label: "字幕朗读",
      required: false,
      storageKey: "captionTtsProvider",
      defaultProvider: "off",
      copy: "可选功能：用语音朗读翻译后的字幕。",
    },
    dubPipeline: {
      id: "dubPipeline",
      label: "标准配音流程",
      required: true,
      storageKey: "dubProvider",
      defaultProvider: "kyma",
      copy: "分块音频配音。Kyma 在这条标准通道和独立的实时通道中共用同一个密钥。",
    },
    realtimeBridge: {
      id: "realtimeBridge",
      label: "实时桥接",
      required: true,
      storageKey: "realtimeProvider",
      defaultProvider: "kyma-realtime",
      copy: "低延迟实时桥接。Kyma 在这条实时通道和独立的标准通道中共用同一个密钥。",
    },
  });

  const modes = Object.freeze({
    caption: {
      id: "caption",
      label: "免费字幕",
      badge: "字幕 · 免费",
      slots: ["translator", "stt", "tts"],
      engines: ["google-free", "gemini", "openrouter", "groq", "libretranslate", "openai", "google-cloud", "custom-gateway"],
      defaultEngine: "google-free",
      requiredProviders: [],
      optionalFallbackProviders: ["soniox"],
      copy: "以文字为主的翻译。优先使用 YouTube 自带字幕。",
    },
    standard: {
      id: "standard",
      label: "标准配音",
      badge: "标准 · 音频",
      slots: ["dubPipeline"],
      engines: ["self-hosted-gateway", "kyma", "openai-direct-dub", "elevenlabs-dubbing", "replicate-dub"],
      requiredProviders: ["self-hosted-gateway"],
      optionalFallbackProviders: [],
      copy: "以音频为主的翻译，采用分块配音。",
    },
    realtime: {
      id: "realtime",
      label: "实时配音",
      badge: "实时 · 直播",
      slots: ["realtimeBridge"],
      engines: ["kyma-realtime", "openai-realtime-direct", "gemini-live"],
      requiredProviders: ["kyma-realtime"],
      optionalFallbackProviders: [],
      copy: "低延迟实时配音。",
    },
  });

  const keyFields = Object.freeze({
    kymaKey: { label: "Kyma API 密钥（标准 + 实时）", placeholder: "ky-...", secret: true },
    gatewayBaseUrl: { label: "网关接口地址", placeholder: "http://192.168.1.20:8000/v1", secret: false },
    gatewayToken: { label: "网关令牌（可选）", placeholder: "网关不要求时留空", secret: true },
    geminiKey: { label: "Gemini API 密钥", placeholder: "AIza...", secret: true },
    openRouterKey: { label: "OpenRouter 密钥", placeholder: "sk-or-...", secret: true },
    customProxyApiKey: { label: "自定义 AI 网关密钥", placeholder: "sk-...", secret: true },
    customProxyBaseUrl: { label: "自定义 AI 网关接口地址", placeholder: "https://openrouter.ai/api/v1", secret: false },
    customProxyModelId: { label: "自定义 AI 网关模型 ID", placeholder: "anthropic/claude-3.5-sonnet", secret: false },
    customTtsApiKey: { label: "自定义神经语音密钥", placeholder: "Secret Key / Token...", secret: true },
    customTtsBaseUrl: { label: "自定义神经语音接口地址", placeholder: "https://api.elevenlabs.io/v1", secret: false },
    customTtsVoiceId: { label: "自定义神经语音 ID", placeholder: "音色 ID 字符串", secret: false },
    customTtsModelId: { label: "自定义神经语音模型 ID", placeholder: "eleven_turbo_v2_5", secret: false },
    groqApiKey: { label: "Groq 密钥", placeholder: "gsk_...", secret: true },
    huggingFaceToken: { label: "Hugging Face 令牌", placeholder: "hf_...", secret: true },
    openaiKey: { label: "OpenAI 密钥", placeholder: "sk-...", secret: true },
    googleCloudKey: { label: "Google Cloud 密钥", placeholder: "AIza...", secret: true },
    libreTranslateUrl: { label: "LibreTranslate 地址", placeholder: "http://localhost:5000", secret: false },
    libreTranslateKey: { label: "LibreTranslate 密钥", placeholder: "可选的 API 密钥", secret: true },
    sonioxApiKey: { label: "Soniox 密钥", placeholder: "Soniox API 密钥", secret: true },
    elevenLabsKey: { label: "ElevenLabs API 密钥", placeholder: "sk_...", secret: true },
    minimaxKey: { label: "MiniMax API 密钥", placeholder: "MiniMax 密钥", secret: true },
    replicateKey: { label: "Replicate 令牌", placeholder: "r8_...", secret: true },
  });

  const capabilityBySlot = Object.freeze({
    translator: "translate",
    stt: "stt",
    tts: "tts",
    dubPipeline: "standardDub",
    realtimeBridge: "realtimeDub",
  });

  const localOnlyProviders = new Set(["none", "off", "browser", "web-speech"]);

  function providerCapabilities(provider) {
    if (!provider) {
      return {
        translate: false,
        stt: false,
        tts: false,
        standardDub: false,
        realtimeDub: false,
        requiresKey: false,
        free: false,
        localOnly: false,
        comingSoon: false,
      };
    }
    const capability = capabilityBySlot[provider.slot];
    return {
      translate: capability === "translate",
      stt: capability === "stt",
      tts: capability === "tts",
      standardDub: capability === "standardDub",
      realtimeDub: capability === "realtimeDub",
      requiresKey: !provider.noKey && !provider.free && (provider.keyFields || []).length > 0,
      free: !!provider.free || !!provider.noKey,
      localOnly: localOnlyProviders.has(provider.id),
      comingSoon: provider.status === "coming-soon",
    };
  }

  function withCapabilities(provider) {
    return provider ? { ...provider, capabilities: providerCapabilities(provider) } : null;
  }

  function providerById(id) {
    return Object.values(providers).find((provider) => provider.id === id) || null;
  }

  function keyFieldsForProvider(providerId) {
    const provider = providerById(providerId);
    if (!provider) return [];
    return [...(provider.keyFields || []), ...(provider.optionalKeyFields || [])];
  }

  function hasRequiredKeys(providerId, values = {}) {
    const provider = providerById(providerId);
    if (!provider) return false;
    if (provider.noKey || provider.free) return true;
    return (provider.keyFields || []).every((key) => String(values[key] || "").trim());
  }

  function missingKeyMessage(providerId) {
    const provider = providerById(providerId);
    const label = provider?.label || "该服务商";
    const slot = slotDefinitions[provider?.slot];
    const destination = slot?.label || "服务商设置";
    return `请在${destination}中填入${label}的密钥，然后重新开始。`;
  }

  function providersForSlot(modeId, slotId, options = {}) {
    return Object.values(providers).filter((provider) =>
      provider.slot === slotId &&
      (provider.modes || []).includes(modeId) &&
      (options.includeRoadmap || provider.status !== "coming-soon")
    );
  }

  function slotsForMode(modeId) {
    const mode = modes[modeId] || modes.caption;
    return (mode.slots || []).map((slotId) => slotDefinitions[slotId]).filter(Boolean);
  }

  function selectedProviderForSlot(slotId, values = {}) {
    const slot = slotDefinitions[slotId];
    if (!slot) return null;
    return providerById(values[slot.storageKey] || slot.defaultProvider);
  }

  function requiredProvidersForMode(modeId, valuesOrEngine = {}) {
    const values = typeof valuesOrEngine === "string"
      ? { translateProvider: valuesOrEngine }
      : valuesOrEngine || {};
    return slotsForMode(modeId)
      .filter((slot) => slot.required)
      .map((slot) => selectedProviderForSlot(slot.id, values)?.id)
      .filter(Boolean);
  }

  const CACHED_MODELS_PREFIX = "lumeo_cached_models_";

  async function getCachedModels(providerId, storage = globalThis.chrome?.storage?.local) {
    if (!storage?.get) return [];
    try {
      const key = `${CACHED_MODELS_PREFIX}${providerId}`;
      const res = await new Promise((resolve) => storage.get(key, resolve));
      const entry = res?.[key];
      if (Array.isArray(entry)) return entry;
      if (Array.isArray(entry?.models)) return entry.models;
      return [];
    } catch {
      return [];
    }
  }

  async function setCachedModels(providerId, models, storage = globalThis.chrome?.storage?.local) {
    if (!storage?.set || !Array.isArray(models)) return;
    try {
      const key = `${CACHED_MODELS_PREFIX}${providerId}`;
      await new Promise((resolve) => storage.set({ [key]: { models, updatedAt: Date.now() } }, resolve));
    } catch {}
  }

  async function fetchProviderModels(providerId, apiKey, options = {}) {
    const fetchFn = options.fetch || globalThis.fetch;
    const cleanKey = String(apiKey || "").trim();
    if (!cleanKey) {
      throw new Error("获取模型列表需要 API 密钥。");
    }

    if (providerId === "gemini") {
      const url = `https://generativelanguage.googleapis.com/v1beta/models`;
      const res = await fetchFn(url, { headers: { "x-goog-api-key": cleanKey }, signal: options.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }
      const rawList = Array.isArray(data?.models) ? data.models : [];
      const models = rawList
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => ({
          id: String(m.name || "").replace(/^models\//, ""),
          name: m.displayName || String(m.name || "").replace(/^models\//, ""),
        }))
        .filter((m) => m.id);

      if (models.length) {
        await setCachedModels(providerId, models, options.storage);
      }
      return models;
    }

    if (providerId === "groq") {
      const url = "https://api.groq.com/openai/v1/models";
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${cleanKey}` },
        signal: options.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }
      const rawList = Array.isArray(data?.data) ? data.data : [];
      const models = rawList
        .filter((m) => m.active !== false)
        .map((m) => ({
          id: m.id,
          name: m.id,
        }))
        .filter((m) => m.id && !m.id.includes("whisper"));

      if (models.length) {
        await setCachedModels(providerId, models, options.storage);
      }
      return models;
    }

    if (providerId === "openai") {
      const url = "https://api.openai.com/v1/models";
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${cleanKey}` },
        signal: options.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }
      const rawList = Array.isArray(data?.data) ? data.data : [];
      const chatPrefixes = ["gpt-", "o1-", "o3-", "chatgpt-"];
      const models = rawList
        .filter((m) => chatPrefixes.some((p) => m.id.startsWith(p)))
        .sort((a, b) => (b.created || 0) - (a.created || 0))
        .map((m) => ({
          id: m.id,
          name: m.id,
        }));

      if (models.length) {
        await setCachedModels(providerId, models, options.storage);
      }
      return models;
    }

    if (providerId === "openrouter") {
      const url = "https://openrouter.ai/api/v1/models";
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${cleanKey}` },
        signal: options.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }
      const rawList = Array.isArray(data?.data) ? data.data : [];
      const models = rawList
        .map((m) => ({
          id: m.id,
          name: m.name ? `${m.name} (${m.id})` : m.id,
        }))
        .filter((m) => m.id);

      if (models.length) {
        await setCachedModels(providerId, models, options.storage);
      }
      return models;
    }

    throw new Error(`Provider ${providerId} does not support fetching models.`);
  }

  const exported = {
    __loaded: true,
    providers,
    modes,
    slotDefinitions,
    keyFields,
    capabilityBySlot,
    providerCapabilities,
    withCapabilities,
    providerById,
    keyFieldsForProvider,
    hasRequiredKeys,
    missingKeyMessage,
    providersForSlot,
    slotsForMode,
    selectedProviderForSlot,
    requiredProvidersForMode,
    fetchProviderModels,
    getCachedModels,
    setCachedModels,
  };

  globalThis.LumeoProviders = exported;
  if (typeof window !== "undefined") {
    window.LumeoProviders = exported;
  }
})();
