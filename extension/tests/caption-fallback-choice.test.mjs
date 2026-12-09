import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { transformManifest } from "../scripts/build-targets.mjs";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const desktopChrome = { mobile: false, platform: "Linux", brands: [{ brand: "Google Chrome" }] };

async function setup({ target = "chrome", userAgentData = desktopChrome, brave } = {}) {
  const { window } = await createSandboxWindow();
  window.chrome = { runtime: { getManifest: () => transformManifest(manifest, target) } };
  Object.defineProperties(window.navigator, {
    userAgentData: { value: userAgentData },
    brave: { value: brave },
  });
  loadService("lib/browser-api.js", window);
  loadService("ui/caption-fallback-choice.js", window);
  return { window, api: window.LumeoCaptionFallbackChoice };
}

describe("ui/caption-fallback-choice.js", () => {
  it("renders no-caption fallback choices and track diagnostics", async () => {
    const { window, api } = await setup();
    const listeners = vi.spyOn(window.HTMLButtonElement.prototype, "addEventListener");
    const callbacks = {
      onChromeLiveCaption: vi.fn(),
      onGemini: vi.fn(),
      onGroq: vi.fn(),
      onOpenAI: vi.fn(),
      onSoniox: vi.fn(),
      onStandard: vi.fn(),
      onRetry: vi.fn(),
      onCancel: vi.fn(),
    };

    const node = api.create({
      reason: "No track",
      diagnostics: { reason: "no-target-language", tracks: [{ languageCode: "en", kind: "asr", name: "English" }] },
      ...callbacks,
    });

    expect(node.querySelector("strong").textContent).toBe("没有匹配语言的字幕");
    expect(node.textContent).toContain("No track");
    expect(node.textContent).toContain("检测到的字幕轨（1）");
    expect(node.textContent).toContain("en · 自动 — English");

    const buttons = Array.from(node.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Chrome 实时字幕（0 费用 · 免费）",
      "试用 Gemini AI 语音识别（免费额度）",
      "试用 Groq Whisper",
      "试用 OpenAI Whisper",
      "试用 Soniox 语音识别",
      "切换到标准配音",
      "重新获取字幕",
      "取消",
    ]);

    window.document.body.appendChild(node);
    for (const button of buttons) {
      button.click();
      button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    }
    for (const callback of Object.values(callbacks)) expect(callback).not.toHaveBeenCalled();

    // JSDOM only dispatches untrusted clicks. Exercise the trusted branch at the listener boundary.
    for (const [type, listener] of listeners.mock.calls) {
      if (type === "click") listener({ isTrusted: true });
    }
    expect(callbacks.onChromeLiveCaption).toHaveBeenCalledOnce();
    expect(callbacks.onGemini).toHaveBeenCalledOnce();
    expect(callbacks.onGroq).toHaveBeenCalledOnce();
    expect(callbacks.onOpenAI).toHaveBeenCalledOnce();
    expect(callbacks.onSoniox).toHaveBeenCalledOnce();
    expect(callbacks.onStandard).toHaveBeenCalledOnce();
    expect(callbacks.onRetry).toHaveBeenCalledOnce();
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(window.LumeoCaptionFallbackChoice.__loaded).toBe(true);
    window.close();
  });

  it.each([
    ["Firefox build", { target: "firefox" }],
    ["Edge build", { target: "edge" }],
    ["Opera build", { target: "opera" }],
    ["Chromium sideload", { userAgentData: { ...desktopChrome, brands: [{ brand: "Chromium" }] } }],
    ["Brave sideload", { brave: {} }],
    ["mobile Chrome", { userAgentData: { ...desktopChrome, platform: "Android", mobile: true } }],
    ["Android tablet", { userAgentData: { ...desktopChrome, platform: "Android" } }],
    ["browser without client hints", { userAgentData: null }],
  ])("hides Live Caption on %s without hiding other fallback choices", async (_name, browser) => {
    const { api, window } = await setup(browser);
    try {
      const node = api.create({ onChromeLiveCaption: vi.fn(), onGemini: vi.fn() });
      expect(Array.from(node.querySelectorAll("button"), (button) => button.textContent)).toEqual([
        "试用 Gemini AI 语音识别（免费额度）",
        "重新获取字幕",
        "取消",
      ]);
    } finally {
      window.close();
    }
  });

  it("maps fallback titles by failure reason", async () => {
    const { api } = await setup();

    expect(api.fallbackTitle({ reason: "timedtext-empty-body" })).toBe("YouTube 返回了空字幕");
    expect(api.fallbackTitle({ reason: "other" })).toBe("没有找到 YouTube 字幕");
  });
});
