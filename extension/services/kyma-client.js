(() => {
  "use strict";

  if (window.LumeoKyma?.__loaded) return;

  const KYMA_BASE = "https://api.kymaapi.com/v1";

  // The self-hosted gateway speaks the same protocol but is not Kyma, so its
  // errors have to be read as what they are. Telling someone their "Kyma
  // key" is wrong when they never set one sends them looking in the wrong
  // place.
  //
  // The gateway wraps the provider's answer in {"detail": "<json>"}, which is
  // how its errors are told apart from Kyma's own.
  function parseGatewayError(status, errText) {
    let parsed = null;
    try {
      parsed = JSON.parse(errText);
    } catch {
      return null;
    }
    if (typeof parsed?.detail !== "string") return null;

    let provider = null;
    try {
      provider = JSON.parse(parsed.detail);
    } catch {
      provider = { message: parsed.detail };
    }
    const error = provider?.error || provider || {};
    const type = error.type || "";
    const message = error.message || parsed.detail || "";

    if (status === 429 || type === "rate_limit_error" || /2056|用量上限/i.test(message)) {
      return {
        user: "翻译服务额度用完了。请在 MiniMax 控制台充值或升级套餐后重试。",
        cta: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
        ctaLabel: "去 MiniMax 控制台",
      };
    }
    if (status === 401 || status === 403 || type === "authorized_error") {
      return { user: "翻译服务拒绝了网关的密钥。请检查 Lumeo 设置里的网关密钥。" };
    }
    if (status === 502 || status === 503) {
      return { user: "网关连不上翻译服务。请检查那台机器的网络或代理设置。" };
    }
    if (status >= 400) {
      return { user: `网关返回 ${status}：${String(message).slice(0, 140)}` };
    }
    return null;
  }

  function parseError(status, errText) {
    // A gateway error is not a Kyma error, so it is read first.
    const gatewayError = parseGatewayError(status, errText);
    if (gatewayError) return gatewayError;
    try {
      const parsed = JSON.parse(errText);
      const err = parsed.error || {};
      if (err.code === "endpoint_retired" || status === 410) {
        return { user: "Kyma 已停用该服务（Kyma 实时通道已暂停）。请改用标准配音或字幕模式。" };
      }
      if (err.type === "billing_error" || status === 402 || err.code === "insufficient_balance") {
        return {
          user: err.code === "model_requires_paid"
            ? "该 Kyma 模型需要充值余额。请充值后重试。"
            : "Kyma 余额不足。",
          cta: parsed.topup_url || err.cta_url || "https://kymaapi.com/billing",
          ctaLabel: "去充值",
        };
      }
      if (err.type === "authentication_error" || status === 401) {
        return { user: "Kyma 拒绝了该 API 密钥。请检查 Lumeo 设置里的 Kyma 密钥。" };
      }
      if (err.code === "model_not_found") {
        return { user: `Kyma 已不再提供该模型${err.message ? `（${err.message}）` : ""}。请更新 Lumeo。` };
      }
      if (err.code === "too_many_sessions") {
        return { user: "已达到 Kyma 会话数量上限。请停止另一个 Lumeo 会话后重试。" };
      }
      if (err.code === "upstream_error") {
        return { user: "Kyma 服务暂时不可用，请一分钟后重试。" };
      }
      if (err.code === "rate_limited" || err.type === "rate_limit_error") {
        return { user: "已触发 Kyma 频率限制。请等待 30 秒后重试。" };
      }
      if (err.message) return { user: `Kyma ${status}：${err.message}。请检查你的 Kyma 密钥/会话，然后重试。` };
    } catch {
      // Fall through to raw text.
    }
    return { user: `Kyma ${status}：${(errText || "").slice(0, 160)}。请检查你的 Kyma 密钥/会话，然后重试。` };
  }

  async function post(path, kymaKey, options = {}) {
    const response = await fetch(`${KYMA_BASE}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${kymaKey}`,
        ...(options.json ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      body: options.json ? JSON.stringify(options.json) : options.body,
      keepalive: !!options.keepalive,
      signal: options.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const parsed = parseError(response.status, text);
      const error = new Error(parsed.user);
      error.cta = parsed.cta;
      error.ctaLabel = parsed.ctaLabel;
      error.status = response.status;
      throw error;
    }
    return options.raw ? response : response.json().catch(() => ({}));
  }

  function heartbeat(sessionId, kymaKey) {
    if (!sessionId || !kymaKey) return Promise.resolve();
    return post(`/realtime/translations/sessions/${sessionId}/heartbeat`, kymaKey)
      .catch(() => {});
  }

  function endSession(sessionId, kymaKey) {
    if (!sessionId || !kymaKey) return Promise.resolve();
    return post(`/realtime/translations/sessions/${sessionId}/end`, kymaKey, { keepalive: true })
      .catch(() => {});
  }

  window.LumeoKyma = {
    __loaded: true,
    KYMA_BASE,
    parseError,
    post,
    heartbeat,
    endSession,
  };
})();
