import { describe, it, expect, beforeEach, vi } from "vitest";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

async function setup() {
  const { window } = await createSandboxWindow();
  loadService("services/kyma-client.js", window);
  return { window, api: window.LumeoKyma };
}

describe("services/kyma-client.js", () => {
  let window;
  let api;

  beforeEach(async () => {
    ({ window, api } = await setup());
  });

  it("reads a gateway quota error as a quota problem, not a Kyma one", () => {
    // The self-hosted gateway wraps the provider's answer in {"detail": "<json>"}.
    // Saying "wait 30 seconds" for an exhausted plan sends the user in the
    // wrong direction entirely.
    const body = JSON.stringify({
      detail: JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "已达到 Token Plan 用量上限 (2056)", http_code: "429" },
        request_id: "0769a04345f4fa48865ba08f2ac6a227",
      }),
    });
    const parsed = api.parseError(429, body);
    expect(parsed.user).toContain("额度用完");
    expect(parsed.user).not.toContain("Kyma");
    expect(parsed.ctaLabel).toBe("去 MiniMax 控制台");
  });

  it("reads a gateway transport failure as a gateway problem", () => {
    const parsed = api.parseError(502, JSON.stringify({ detail: "Translation provider unreachable" }));
    expect(parsed.user).toContain("网关");
    expect(parsed.user).not.toContain("Kyma");
  });

  it("keeps Kyma's own messages for Kyma errors", () => {
    // A gateway error and a Kyma error must not be confused for one another.
    expect(api.parseError(402, JSON.stringify({ error: { type: "billing_error" } })).user)
      .toContain("Kyma");
    expect(api.parseError(429, JSON.stringify({ error: { type: "rate_limit_error" } })).user)
      .toContain("30 秒");
  });

  it("normalizes known Kyma error codes", () => {
    expect(api.parseError(402, JSON.stringify({ error: { code: "insufficient_balance", cta_url: "https://pay" } })))
      .toEqual({ user: "Kyma 余额不足。", cta: "https://pay", ctaLabel: "去充值" });
    expect(api.parseError(409, JSON.stringify({ error: { code: "too_many_sessions" } })).user)
      .toBe("已达到 Kyma 会话数量上限。请停止另一个 Lumeo 会话后重试。");
    expect(api.parseError(502, JSON.stringify({ error: { code: "upstream_error" } })).user)
      .toBe("Kyma 服务暂时不可用，请一分钟后重试。");
    expect(api.parseError(429, JSON.stringify({ error: { code: "rate_limited" } })).user)
      .toBe("已触发 Kyma 频率限制。请等待 30 秒后重试。");
  });

  it("maps the error codes Kyma returns today", () => {
    expect(api.parseError(410, JSON.stringify({ error: { code: "endpoint_retired", message: "Gone" } })).user)
      .toBe("Kyma 已停用该服务（Kyma 实时通道已暂停）。请改用标准配音或字幕模式。");
    expect(api.parseError(402, JSON.stringify({
      error: { type: "billing_error", code: "insufficient_credits" },
      topup_url: "https://kymaapi.com/billing",
    }))).toEqual({ user: "Kyma 余额不足。", cta: "https://kymaapi.com/billing", ctaLabel: "去充值" });
    expect(api.parseError(402, JSON.stringify({ error: { type: "billing_error", code: "model_requires_paid" } })).user)
      .toBe("该 Kyma 模型需要充值余额。请充值后重试。");
    expect(api.parseError(401, JSON.stringify({ error: { type: "authentication_error", code: "invalid_api_key" } })).user)
      .toBe("Kyma 拒绝了该 API 密钥。请检查 Lumeo 设置里的 Kyma 密钥。");
    expect(api.parseError(429, JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded" } })).user)
      .toBe("已触发 Kyma 频率限制。请等待 30 秒后重试。");
    expect(api.parseError(404, JSON.stringify({ error: { code: "model_not_found", message: "no such model" } })).user)
      .toContain("Kyma 已不再提供该模型");
  });

  it("falls back to provider messages and raw response text", () => {
    expect(api.parseError(400, JSON.stringify({ error: { message: "bad payload" } })).user)
      .toBe("Kyma 400：bad payload。请检查你的 Kyma 密钥/会话，然后重试。");
    expect(api.parseError(500, "bad gateway").user)
      .toBe("Kyma 500：bad gateway。请检查你的 Kyma 密钥/会话，然后重试。");
  });

  it("posts JSON with bearer auth and returns parsed JSON", async () => {
    window.fetch = vi.fn(async (url, init) => ({
      ok: true,
      async json() {
        return { ok: true, url, init };
      },
    }));

    const result = await api.post("/test", "kyma-key", { json: { hello: "world" } });

    expect(window.fetch).toHaveBeenCalledWith("https://api.kymaapi.com/v1/test", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({
        Authorization: "Bearer kyma-key",
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ hello: "world" }),
    }));
    expect(result.ok).toBe(true);
  });

  it("returns raw responses without parsing JSON", async () => {
    const response = { ok: true, json: vi.fn() };
    window.fetch = vi.fn(async () => response);

    await expect(api.post("/raw", "kyma-key", { raw: true })).resolves.toBe(response);
    expect(response.json).not.toHaveBeenCalled();
  });

  it("passes raw body, custom headers, keepalive, and signal without JSON content type", async () => {
    const signal = new AbortController().signal;
    window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));

    await api.post("/body", "kyma-key", {
      body: "abc",
      headers: { "X-Test": "1" },
      keepalive: true,
      signal,
    });

    expect(window.fetch).toHaveBeenCalledWith("https://api.kymaapi.com/v1/body", expect.objectContaining({
      method: "POST",
      headers: {
        Authorization: "Bearer kyma-key",
        "X-Test": "1",
      },
      body: "abc",
      keepalive: true,
      signal,
    }));
  });

  it("throws decorated errors on non-ok responses", async () => {
    window.fetch = vi.fn(async () => ({
      ok: false,
      status: 402,
      async text() {
        return JSON.stringify({ error: { code: "insufficient_balance", cta_url: "https://billing" } });
      },
    }));

    await expect(api.post("/test", "kyma-key")).rejects.toMatchObject({
      message: "Kyma 余额不足。",
      cta: "https://billing",
      ctaLabel: "去充值",
      status: 402,
    });
  });

  it("heartbeat and endSession call session endpoints and swallow failures", async () => {
    window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));

    await api.heartbeat("sess", "kyma-key");
    await api.endSession("sess", "kyma-key");

    expect(window.fetch).toHaveBeenNthCalledWith(
      1,
      "https://api.kymaapi.com/v1/realtime/translations/sessions/sess/heartbeat",
      expect.objectContaining({ method: "POST", headers: { Authorization: "Bearer kyma-key" } }),
    );
    expect(window.fetch).toHaveBeenNthCalledWith(
      2,
      "https://api.kymaapi.com/v1/realtime/translations/sessions/sess/end",
      expect.objectContaining({ method: "POST", keepalive: true }),
    );

    window.fetch = vi.fn(async () => { throw new Error("network"); });
    await expect(api.heartbeat("", "kyma-key")).resolves.toBeUndefined();
    await expect(api.endSession("sess", "")).resolves.toBeUndefined();
    await expect(api.endSession("sess", "kyma-key")).resolves.toBeUndefined();
  });
});
