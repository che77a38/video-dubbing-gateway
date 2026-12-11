import { describe, expect, it, vi, beforeEach } from "vitest";
import fs from "node:fs";
import { createChromeMock } from "./helpers/chrome-mock.mjs";

describe("background gateway proxy — who may use it", () => {
  // The background makes requests to the gateway on behalf of a content
  // script, because a page may not read the gateway's answers.
  //
  // Any page on the internet may talk to the background, so the proxy has
  // to be checked against the tab that is actually running the session.
  // Otherwise a page could borrow the extension to reach the gateway.

  const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
  let chrome;
  let previous;

  beforeEach(() => {
    chrome = createChromeMock({
      manifest,
      onTabMessage: (_tabId, message) => {
        if (message.type === "CONTENT_PING") throw new Error("Receiving end does not exist.");
        return { ok: true };
      },
    });
    chrome.storage.onChanged = { addListener: vi.fn() };
    previous = globalThis.chrome;
    globalThis.chrome = chrome;
  });

  async function startBackground() {
    vi.resetModules();
    await import("../background.js");
  }

  // The background registers one message listener. The legacy actions and
  // the session commands go through it, so it is the one to talk to.
  function listener_() {
    return chrome.__runtimeListeners[0];
  }

  it("refuses a request from a tab that owns no session", async () => {
    await startBackground();
    const listener = listener_();
    expect(listener).toBeTruthy();

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://127.0.0.1:8000/v1/voices",
          method: "GET",
        },
        { tab: { id: 99, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/会话/);
  });

  it("refuses a request for an address that is not the configured gateway", async () => {
    await startBackground();
    const listener = listener_();

    // The session belongs to this tab, but the address is somebody else's.
    await new Promise((resolve) => {
      listener(
        { type: "START", settings: { tier: "standard", gatewayBaseUrl: "http://127.0.0.1:8000/v1" } },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://evil.example.com/v1/voices",
          method: "GET",
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/拦截/);
  });

  it("refuses a path the gateway does not serve", async () => {
    await startBackground();
    const listener = listener_();

    await new Promise((resolve) => {
      listener(
        { type: "START", settings: { tier: "standard", gatewayBaseUrl: "http://127.0.0.1:8000/v1" } },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://127.0.0.1:8000/v1/admin/reset",
          method: "POST",
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/拦截/);
  });
});
