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
    // The background waits for the settings it stored to come back before
    // it answers anything, so a message sent right away would be answered
    // late. A turn of the event loop is enough for that.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  // The background registers one message listener. The legacy actions and
  // the session commands go through it, so it is the one to talk to.
  function listener_() {
    // The background is loaded again for every test, and each load adds a
    // listener. The last one is the one that is running.
    return chrome.__runtimeListeners[chrome.__runtimeListeners.length - 1];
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

  // The gateway writes down the paths it serves, so that a path which is
  // new does not have to be told twice. The paths the extension reaches
  // are read from that list.
  //
  // A path that the gateway serves and the extension does not reach is
  // not a mistake: the list of the extension is what stops it from
  // reaching anything else.
  const gatewayPaths = fs
    .readFileSync("../docs/GATEWAY-PATHS.md", "utf8")
    .split("\n")
    .map((line) => line.match(/^\|\s*`([^`]+)`\s*\|/))
    .filter(Boolean)
    .map((match) => match[1]);

  it("reads the paths the gateway writes down", () => {
    // The list is read from the document, so it cannot drift away from
    // the gateway without a test saying so.
    expect(gatewayPaths.length).toBeGreaterThan(0);
    expect(gatewayPaths).toContain("/audio/transcriptions");
    expect(gatewayPaths).toContain("/audio/speech");
  });

  it("reaches every path a dubbing caller needs", async () => {
    // The paths under the first heading of the document are the ones a
    // caller that dubs a video needs. Every one of them has to be one the
    // extension reaches, or the caller is refused at the door.
    const document = fs.readFileSync("../docs/GATEWAY-PATHS.md", "utf8");
    const dubbing = document.split("## The paths a dubbing caller uses")[1]
      ?.split("##")[0] || "";
    const paths = dubbing
      .split("\n")
      .map((line) => line.match(/^\|\s*`([^`]+)`\s*\|/))
      .filter(Boolean)
      .map((match) => match[1]);
    expect(paths.length).toBeGreaterThan(0);

    await chrome.storage.local.set({ gatewayBaseUrl: "http://127.0.0.1:8000/v1" });
    await startBackground();
    const listener = listener_();
    await new Promise((resolve) => {
      listener(
        { type: "START", settings: { tier: "standard" } },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    for (const path of paths) {
      const reply = await new Promise((resolve) => {
        listener(
          {
            action: "gatewayFetch",
            url: `http://127.0.0.1:8000/v1${path}`,
            method: "GET",
          },
          { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
          resolve,
        );
      });
      // The request has to have gone out: an answer that says there is no
      // session is not a pass, it is a request that was never made.
      expect(reply.error || "").not.toMatch(/拦截|没有正在运行/);
    }
  });

  it.each([
    "/audio/transcriptions",
    "/audio/transcriptions/segments",
    "/audio/transcribe-and-translate",
    "/chat/completions",
    "/audio/speech",
    "/voices",
  ])("lets the gateway's own path %s through", async (path) => {
    // The paths the gateway serves are the ones the extension may reach.
    // A path that is not one of them is refused, so a page cannot use the
    // extension to reach anything else on the machine.
    // The address comes from the extension's own settings, the way it
    // does when the options page saves them.
    await chrome.storage.local.set({ gatewayBaseUrl: "http://127.0.0.1:8000/v1" });
    await startBackground();
    const listener = listener_();

    await new Promise((resolve) => {
      listener(
        { type: "START", settings: { tier: "standard" } },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: `http://127.0.0.1:8000/v1${path}`,
          method: "POST",
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    // The address itself is allowed, so the request goes out and only
    // fails because nothing is listening on the other end.
    expect(reply.error || "").not.toMatch(/拦截|没有正在运行/);
  });
  it("asks both addresses of the gateway and keeps the quicker one", async () => {
    // The gateway answers on two addresses: one over a tunnel and one on
    // the machine's own network. Which is quicker depends on where the
    // browser is, so both are asked and the quicker one is used.
    await chrome.storage.local.set({
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
      gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
    });
    await startBackground();
    const listener = listener_();

    await new Promise((resolve) => {
      listener(
        {
          type: "START",
          settings: {
            tier: "standard",
            gatewayBaseUrl: "http://127.0.0.1:8000/v1",
            gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
          },
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const asked = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      asked.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        arrayBuffer: async () => new ArrayBuffer(4),
      };
    });
    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://127.0.0.1:8000/v1/audio/speech",
          method: "POST",
          body: [],
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    globalThis.fetch = realFetch;

    expect(reply.ok).toBe(true);
    // Both addresses were asked, and the request that was made went to one
    // of them.
    expect(asked.some((url) => url.includes("/health"))).toBe(true);
    expect(asked.some((url) => url.includes("/audio/speech"))).toBe(true);
  });

  it("keeps the address that answered when the other one does not", async () => {
    // The two addresses of the gateway are asked at the same time, and
    // the quicker answer is the one that is used. One of them may not
    // answer at all — the browser may be on the other network — and that
    // must not stop the one that does.
    await chrome.storage.local.set({
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
      gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
    });
    await startBackground();
    const listener = listener_();

    await new Promise((resolve) => {
      listener(
        {
          type: "START",
          settings: {
            tier: "standard",
            gatewayBaseUrl: "http://127.0.0.1:8000/v1",
            gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
          },
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const asked = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      asked.push(String(url));
      // The second address does not answer.
      if (String(url).includes("8001")) throw new Error("not reachable");
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        arrayBuffer: async () => new ArrayBuffer(4),
      };
    });

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://127.0.0.1:8000/v1/audio/speech",
          method: "POST",
          body: [],
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });
    globalThis.fetch = realFetch;

    // The request still went out, to the address that answered.
    // The request still went out, to the address that answered.
    expect(reply.ok).toBe(true);
    // Both addresses were asked.
    expect(asked.some((url) => url.includes("8000/v1/health"))).toBe(true);
    expect(asked.some((url) => url.includes("8001/v1/health"))).toBe(true);
    // The one that answered is the one the request went to.
    const speech = asked.filter((url) => url.includes("/audio/speech"));
    expect(speech.length).toBe(1);
    expect(speech[0]).toContain("8000");
  });

  it("says what this copy of the extension can do", async () => {
    // Chrome keeps serving the files it read when the extension was
    // loaded, so the browser may be running a copy that is older than
    // the one on the disk. When a change seems to have no effect, this
    // says whether the running copy has the thing that was changed.
    await chrome.storage.local.set({
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
      gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
    });
    await startBackground();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const found = await chrome.storage.local.get(["lumeoWhatThisCopyCanDo"]);
    const report = found.lumeoWhatThisCopyCanDo;
    expect(report).toBeTruthy();
    // The two addresses are asked, and the quicker one is used.
    expect(report.twoGatewayAddresses).toBe(true);
    // The second address is kept in the settings.
    expect(report.keepsSecondAddress).toBe(true);
  });

  it("takes the other road when the one it picked is not answering", async () => {
    await chrome.storage.local.set({
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
      gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
    });
    await startBackground();
    const listener = listener_();

    // A session has to be running, or the request is turned away before
    // it reaches the gateway.
    await new Promise((resolve) => {
      listener(
        {
          type: "START",
          settings: {
            tier: "standard",
            gatewayBaseUrl: "http://127.0.0.1:8000/v1",
            gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
          },
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const asked = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      const where = String(url);
      asked.push(where);
      // The health check of both addresses answers.
      if (where.endsWith("/health")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          arrayBuffer: async () => new ArrayBuffer(2),
        };
      }
      // The address that was picked is not answering: the link in front
      // of it gave up.
      if (where.includes(":8000")) {
        return {
          ok: false,
          status: 502,
          headers: { get: () => "text/plain" },
          arrayBuffer: async () => new ArrayBuffer(5),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "audio/ogg" },
        arrayBuffer: async () => new ArrayBuffer(8),
      };
    });

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://127.0.0.1:8000/v1/audio/speech",
          method: "POST",
          body: [],
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    globalThis.fetch = realFetch;

    // The answer came from the other address.
    expect(reply.ok).toBe(true);
    expect(reply.status).toBe(200);
    // Both addresses were used for the request: the one that was picked,
    // and then the other one when it did not answer.
    const requests = asked.filter((where) => where.includes("/audio/speech"));
    expect(requests.length).toBe(2);
    expect(requests[0]).not.toBe(requests[1]);
  });

  it("refuses an address that is not the gateway's", async () => {
    await chrome.storage.local.set({
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
      gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
    });
    await startBackground();
    const listener = listener_();

    await new Promise((resolve) => {
      listener(
        {
          type: "START",
          settings: {
            tier: "standard",
            gatewayBaseUrl: "http://127.0.0.1:8000/v1",
            gatewayFallbackBaseUrl: "http://127.0.0.1:8001/v1",
          },
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    const reply = await new Promise((resolve) => {
      listener(
        {
          action: "gatewayFetch",
          url: "http://127.0.0.1:9999/steal",
          method: "GET",
        },
        { tab: { id: 7, url: "https://www.bilibili.com/video/BV1BJgC6yE3s/" } },
        resolve,
      );
    });

    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/拦截/);
  });

});
