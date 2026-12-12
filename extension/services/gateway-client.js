(() => {
  "use strict";

  // A fetch that reaches the gateway.
  //
  // The gateway was written to be called by something that is not a web
  // page, so it answers with no CORS headers. A content script on another
  // site's page may not read such a response: the browser blocks it, and
  // the request hangs instead of failing.
  //
  // The background can make the request, because it holds the host
  // permissions. So the content script asks the background to make it, and
  // the answer comes back over the message channel.
  //
  // The response is rebuilt here into something shaped like a Response, so
  // that the code that uses it does not have to know how the answer
  // travelled.

  if (window.LumeoGatewayClient?.__loaded) return;

  const TEXTUAL = /^(text\/|application\/(json|xml|javascript))/i;

  function bytesToBlob(bytes, contentType) {
    return new Blob([new Uint8Array(bytes)], { type: contentType || "application/octet-stream" });
  }

  function textOf(bytes) {
    try {
      return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
    } catch {
      return "";
    }
  }

  /**
   * Build a Response-shaped object from what the background handed back.
   */
  function buildResponse(result) {
    const body = Array.isArray(result?.body) ? result.body : [];
    const contentType = result?.contentType || "";
    // The headers are what a caller checks to tell text from audio, so
    // they are set the way a real response would set them.
    const headers = new Headers();
    if (contentType) headers.set("Content-Type", contentType);

    const response = {
      ok: !!result?.ok,
      status: Number(result?.status) || 0,
      statusText: "",
      url: result?.url || "",
      headers,
      async text() {
        return textOf(body);
      },
      async json() {
        return JSON.parse(textOf(body));
      },
      async arrayBuffer() {
        return new Uint8Array(body).buffer;
      },
      async blob() {
        return bytesToBlob(body, contentType);
      },
    };
    if (TEXTUAL.test(contentType) || !contentType) {
      response.text = async () => textOf(body);
    }
    return response;
  }

  /**
   * The fetch the pipelines use when they talk to the gateway.
   *
   * It takes the same arguments as fetch and answers with something shaped
   * like a Response. A body that is not a string is sent as bytes, because
   * the audio that goes to the speech recogniser is a file.
   */
  async function gatewayFetch(input, init = {}) {
    const url = typeof input === "string" ? input : String(input?.url || "");
    const method = String(init?.method || "GET").toUpperCase();

    const headers = {};
    const rawHeaders = init?.headers;
    if (rawHeaders && typeof rawHeaders.forEach === "function") {
      rawHeaders.forEach((value, key) => { headers[key] = value; });
    } else if (rawHeaders && typeof rawHeaders === "object") {
      Object.assign(headers, rawHeaders);
    }

    let body = null;
    const raw = init?.body;
    if (raw !== undefined && raw !== null && method !== "GET" && method !== "HEAD") {
      if (typeof raw === "string") {
        body = Array.from(new TextEncoder().encode(raw));
        if (!headers["Content-Type"] && !headers["content-type"]) {
          headers["Content-Type"] = "text/plain;charset=UTF-8";
        }
      } else if (raw instanceof ArrayBuffer) {
        body = Array.from(new Uint8Array(raw));
      } else if (ArrayBuffer.isView(raw)) {
        body = Array.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      } else if (raw instanceof Blob) {
        body = Array.from(new Uint8Array(await raw.arrayBuffer()));
      } else if (raw instanceof FormData) {

        // The file that goes to the speech recogniser. It is sent as the
        // parts it is made of, because the message channel carries bytes
        // and not a form.
        const parts = [];
        for (const [name, value] of raw.entries()) {
          if (typeof value === "string") {
            parts.push({ name, text: value });
          } else {
            parts.push({
              name,
              filename: value.name || "chunk.wav",
              contentType: value.type || "application/octet-stream",
              bytes: Array.from(new Uint8Array(await value.arrayBuffer())),
            });
          }
        }
        const reply = await sendToBackground({
          url, method, headers, multipart: parts, requestId: nextRequestId(),
        }, init?.signal);
        return buildResponse(reply);
      } else {
        body = Array.from(new TextEncoder().encode(String(raw)));
      }
    }

    return buildResponse(await sendToBackground({
      url, method, headers, body, requestId: nextRequestId(),
    }, init?.signal));
  }

  let requestCounter = 0;
  function nextRequestId() {
    requestCounter += 1;
    return `gw-${Date.now()}-${requestCounter}`;
  }

  /**
   * Ask the background to make the request.
   */
  function sendToBackground(payload, signal) {
    return new Promise((resolve, reject) => {
      // The request is made by the background, so an abort here has to be
      // told to it: the signal cannot cross the message channel on its own,
      // and without it a request that hangs would hang here for ever.
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try {
          chrome.runtime.sendMessage({
            action: "gatewayFetchAbort",
            requestId: payload.requestId,
          });
        } catch {}
        reject(new DOMException("请求已取消。", "AbortError"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        chrome.runtime.sendMessage({ action: "gatewayFetch", ...payload }, (reply) => {
          signal?.removeEventListener?.("abort", onAbort);
          if (aborted) return;
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message || "网关请求失败。"));
            return;
          }
          if (!reply?.ok) {
            reject(new Error(reply?.error || "网关请求失败。"));
            return;
          }
          resolve(reply);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Whether a request should go through the background.
   *
   * The gateway answers with no CORS headers, so a request to it has to be
   * made by the background. The address it answers at is the one in the
   * settings, and the voice engine may be pointed at the same machine, so
   * both are accepted.
   */
  function isGatewayRequest(url, options = {}) {
    const target = String(url || "");
    if (!/\/v1(\/|$)/.test(target)) return false;
    return [options.gatewayBaseUrl, options.customTtsBaseUrl]
      .map((value) => String(value || "").trim().replace(/\/+$/, ""))
      .filter(Boolean)
      .some((base) => target.startsWith(base));
  }

  window.LumeoGatewayClient = {
    __loaded: true,
    fetch: gatewayFetch,
    buildResponse,
    isGatewayRequest,
  };
})();
