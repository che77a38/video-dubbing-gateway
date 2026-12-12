import { describe, it, expect, beforeAll } from "vitest";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

describe("services/providers.js", () => {
  let api;

  beforeAll(async () => {
    const { window } = await createSandboxWindow();
    loadService("services/providers.js", window);
    api = window.LumeoProviders;
  });

  it("reports hasRequiredKeys for no-key providers as true", () => {
    expect(api.hasRequiredKeys("google-free", {})).toBe(true);
    expect(api.hasRequiredKeys("browser", {})).toBe(true);
    expect(api.hasRequiredKeys("off", {})).toBe(true);
  });

  it("reports hasRequiredKeys based on the declared keyFields", () => {
    expect(api.hasRequiredKeys("gemini", {})).toBe(false);
    expect(api.hasRequiredKeys("gemini", { geminiKey: "AIza" })).toBe(true);
    expect(api.hasRequiredKeys("openrouter", { openRouterKey: "sk-or-x" })).toBe(true);
  });

  it("builds actionable missing-key copy", () => {
    expect(api.missingKeyMessage("kyma-realtime"))
      .toBe("请在实时桥接中填入Kyma WebRTC的密钥，然后重新开始。");
    expect(api.missingKeyMessage("gemini"))
      .toBe("请在字幕翻译器中填入Gemini的密钥，然后重新开始。");
  });

  it("resolves required providers per mode using the current selection", () => {
    expect(api.requiredProvidersForMode("caption", {})).toEqual(["google-free"]);
    expect(api.requiredProvidersForMode("caption", { translateProvider: "gemini" })).toEqual(["gemini"]);
    expect(api.requiredProvidersForMode("standard", { dubProvider: "kyma" })).toEqual(["kyma"]);
    expect(
      api.requiredProvidersForMode("realtime", { realtimeProvider: "kyma-realtime" }),
    ).toEqual(["kyma-realtime"]);
  });

  it("filters available providers for a given slot and mode", () => {
    const translators = api.providersForSlot("caption", "translator").map((p) => p.id);
    expect(translators).toContain("google-free");
    expect(translators).toContain("gemini");
    expect(translators).not.toContain("kyma");
    expect(translators).not.toContain("huggingface");
  });

  it("can include roadmap-only providers explicitly", () => {
    const translators = api.providersForSlot("caption", "translator", { includeRoadmap: true }).map((p) => p.id);
    expect(translators).toContain("huggingface");
  });

  it("exposes keyFieldsForProvider including optional fields", () => {
    const libreFields = api.keyFieldsForProvider("libretranslate");
    expect(libreFields).toContain("libreTranslateUrl");
    expect(libreFields).toContain("libreTranslateKey");
    expect(api.keyFieldsForProvider("openai-tts")).toContain("openaiKey");
  });

  it("derives capability flags from provider slots and status", () => {
    expect(api.providerCapabilities(api.providerById("google-free"))).toMatchObject({
      translate: true,
      stt: false,
      requiresKey: false,
      free: true,
      comingSoon: false,
    });
    expect(api.providerCapabilities(api.providerById("groq-whisper"))).toMatchObject({
      stt: true,
      requiresKey: true,
      localOnly: false,
    });
    expect(api.providerCapabilities(api.providerById("kyma"))).toMatchObject({
      standardDub: true,
      realtimeDub: false,
      requiresKey: true,
    });
    expect(api.providerCapabilities(api.providerById("kyma-realtime"))).toMatchObject({
      standardDub: false,
      realtimeDub: true,
      requiresKey: true,
    });
    expect(api.providerCapabilities(api.providerById("openai-direct-dub"))).toMatchObject({
      standardDub: true,
      comingSoon: true,
    });
  });

  it("registers vendor-neutral custom-gateway and custom-voice-engine providers correctly", () => {
    const gateway = api.providerById("custom-gateway");
    expect(gateway).toBeTruthy();
    expect(gateway.slot).toBe("translator");
    expect(gateway.keyFields).toContain("customProxyApiKey");
    expect(api.hasRequiredKeys("custom-gateway", {})).toBe(false);
    expect(api.hasRequiredKeys("custom-gateway", { customProxyApiKey: "sk-custom-123" })).toBe(true);

    const voiceEngine = api.providerById("custom-voice-engine");
    expect(voiceEngine).toBeTruthy();
    expect(voiceEngine.slot).toBe("tts");
    expect(voiceEngine.keyFields).toContain("customTtsApiKey");
    expect(api.hasRequiredKeys("custom-voice-engine", {})).toBe(false);
    expect(api.hasRequiredKeys("custom-voice-engine", { customTtsApiKey: "secret-token" })).toBe(true);
  });

  it("registers gemini-stt and openai-whisper in stt slot with proper key requirements", () => {
    const sttProviders = api.providersForSlot("caption", "stt").map((p) => p.id);
    expect(sttProviders).toContain("gemini-stt");
    expect(sttProviders).toContain("openai-whisper");
    expect(sttProviders).toContain("groq-whisper");

    expect(api.hasRequiredKeys("gemini-stt", {})).toBe(false);
    expect(api.hasRequiredKeys("gemini-stt", { geminiKey: "AIza-test" })).toBe(true);

    expect(api.hasRequiredKeys("openai-whisper", {})).toBe(false);
    expect(api.hasRequiredKeys("openai-whisper", { openaiKey: "sk-test" })).toBe(true);
  });
});

describe("the realtime tier and the self-hosted gateway", () => {
  // The gateway serves the transcription, the translation and the voice.
  // It has no streaming path, so it cannot serve the realtime tier. That
  // is not a temporary state: the gateway's endpoints are fixed.
  //
  // It shows up in the choices: the realtime tier offers the Kyma bridge
  // and nothing else, so a user who has set the gateway up cannot pick it
  // for the realtime tier and then wonder why it does not work.
  it("does not offer the self-hosted gateway for the realtime tier", async () => {
    const { window: win } = await createSandboxWindow({ url: "https://www.bilibili.com/" });
    loadService("services/providers.js", win);
    const api = win.LumeoProviders;

    const realtime = api.providersForSlot("realtime", "realtimeBridge").map((p) => p.id);
    expect(realtime).toContain("kyma-realtime");
    expect(realtime).not.toContain("self-hosted-gateway");

    // The standard tier is the one the gateway serves.
    const standard = api.providersForSlot("standard", "dubPipeline").map((p) => p.id);
    expect(standard).toContain("self-hosted-gateway");
  });
});
