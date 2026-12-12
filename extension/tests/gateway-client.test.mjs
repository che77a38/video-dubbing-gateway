import { describe, it, expect, beforeEach, vi } from "vitest";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

describe("services/gateway-client.js — reaching the gateway from a page", () => {
  // The gateway answers with no CORS headers, because it was written to be
  // called by something that is not a web page. A content script on another
  // site's page may not read such an answer: the browser blocks it, and the
  // request hangs rather than failing.
  //
  // So the request goes through the background, which holds the host
  // permissions. These are the checks that the hand-off is made properly.

  let win;
  let api;
  let sent;

  beforeEach(async () => {
    ({ window: win } = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/",
    }));

    sent = [];
    win.chrome = {
      runtime: {
        sendMessage(message, callback) {
          sent.push(message);
          // The background answers with a body of bytes.
          const body = new TextEncoder().encode(
            JSON.stringify({ text: "一段中文。" }),
          );
          callback({
            ok: true,
            status: 200,
            contentType: "application/json",
            body: Array.from(body),
          });
        },
        lastError: null,
      },
    };

    loadService("services/gateway-client.js", win);
    api = win.LumeoGatewayClient;
  });

  it("hands the request to the background instead of making it itself", async () => {
    const response = await api.fetch("http://127.0.0.1:8000/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
    });

    expect(sent.length).toBe(1);
    expect(sent[0].action).toBe("gatewayFetch");
    expect(sent[0].url).toBe("http://127.0.0.1:8000/v1/chat/completions");
    expect(sent[0].method).toBe("POST");
    expect(response.ok).toBe(true);
  });

  it("does not send the request from the page at all", async () => {
    // A fetch made by the page would be blocked, and the promise would
    // never settle. The page's own fetch must not be used.
    let pageFetchCalled = false;
    win.fetch = () => {
      pageFetchCalled = true;
      throw new Error("the page must not make this request itself");
    };

    await api.fetch("http://127.0.0.1:8000/v1/voices", { method: "GET" });
    expect(pageFetchCalled).toBe(false);
  });

  it("gives the answer back as something shaped like a response", async () => {
    const response = await api.fetch("http://127.0.0.1:8000/v1/chat/completions", {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    const data = await response.json();
    expect(data.text).toBe("一段中文。");
  });

  it("carries the bearer token over to the background", async () => {
    await api.fetch("http://127.0.0.1:8000/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer secret-token" },
      body: "{}",
    });
    expect(sent[0].headers.Authorization).toBe("Bearer secret-token");
  });

  it("sends the audio as the parts of a form", async () => {
    // The speech recogniser takes a file. The message channel carries
    // bytes, so the file travels as bytes and is put back together by the
    // background.
    const form = new win.FormData();
    form.append("file", new win.Blob([new Uint8Array(5000)], { type: "audio/wav" }), "chunk.wav");
    form.append("model", "whisper");

    await api.fetch("http://127.0.0.1:8000/v1/audio/transcriptions", {
      method: "POST",
      body: form,
    });

    expect(sent[0].multipart).toBeTruthy();
    const file = sent[0].multipart.find((part) => part.name === "file");
    expect(file.bytes.length).toBe(5000);
    expect(file.filename).toBe("chunk.wav");
    // The other parts travel as text.
    const model = sent[0].multipart.find((part) => part.name === "model");
    expect(model.text).toBe("whisper");
  });

  it("knows which requests have to go through the background", () => {
    // The gateway answers with no CORS headers, so a request to it has to
    // be made by the background. The voice engine may be pointed at the
    // same machine, so both addresses count.
    const isGateway = api.isGatewayRequest;
    expect(isGateway("http://127.0.0.1:8000/v1/chat/completions", {
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
    })).toBe(true);
    expect(isGateway("http://127.0.0.1:8000/v1/audio/speech", {
      customTtsBaseUrl: "http://127.0.0.1:8000/v1",
    })).toBe(true);
    // A request to somebody else's address does not.
    expect(isGateway("https://api.openai.com/v1/chat/completions", {
      gatewayBaseUrl: "http://127.0.0.1:8000/v1",
    })).toBe(false);
    // And with nothing configured, nothing is a gateway request.
    expect(isGateway("http://127.0.0.1:8000/v1/chat/completions", {})).toBe(false);
  });

  it("says so when the background refuses", async () => {
    win.chrome.runtime.sendMessage = (_message, callback) => {
      callback({ ok: false, error: "已拦截非网关地址。" });
    };
    await expect(api.fetch("http://127.0.0.1:8000/v1/voices", {})).rejects.toThrow(/拦截/);
  });
});

describe("aborting a request that goes through the background", () => {
  it("tells the background to stop when the signal goes off", async () => {
    const { window: win } = await createSandboxWindow({ url: "https://www.bilibili.com/" });
    loadService("services/gateway-client.js", win);

    const sent = [];
    win.chrome = {
      runtime: {
        sendMessage: (message, callback) => {
          sent.push(message);
          // The background never answers: the request hangs. The abort is
          // what has to end it.
          if (message.action === "gatewayFetchAbort") {
            setTimeout(() => callback?.({ ok: true }), 0);
          }
          return undefined;
        },
      },
    };

    const controller = new win.AbortController();
    const promise = win.LumeoGatewayClient.fetch("http://127.0.0.1:8000/v1/chat/completions", {
      method: "POST",
      body: "hello",
      signal: controller.signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();

    await expect(promise).rejects.toThrow(/取消|abort|Abort/i);

    // The background is told, so it does not keep waiting either.
    const abort = sent.find((m) => m.action === "gatewayFetchAbort");
    expect(abort).toBeTruthy();
    expect(abort.requestId).toBeTruthy();
    // The request carries the same id, so the background knows which one
    // to stop.
    const request = sent.find((m) => m.action === "gatewayFetch");
    expect(request.requestId).toBe(abort.requestId);
  });
});
