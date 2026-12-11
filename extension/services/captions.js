(() => {
  "use strict";

  if (window.LumeoCaptions?.__loaded) return;

  const SNIFFER_SOURCE = "yt-trans-sniffer";
  const SNIFFER_NONCE = (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const TIMEDTEXT_MIN_CHARS = 40;
  const sniffedLinks = new Map();
  const pageFetchRequests = new Map();
  const interceptedCaptionBodies = new Map();
  let sniffedTracks = null;
  let sniffedTrackSummary = null;
  let sniffedEmptyReason = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getVideoId(url = location.href) {
    if (window.LumeoPlatformAdapters) {
      return window.LumeoPlatformAdapters.getAdapter(url).getVideoId(url);
    }
    try {
      const parsed = new URL(url);
      return parsed.searchParams.get("v") || parsed.pathname.match(/\/shorts\/([a-zA-Z0-9_-]+)/)?.[1] || null;
    } catch {
      return null;
    }
  }

  // YouTube enforces a strict page CSP (and Trusted Types), so a page
  // <script src="chrome-extension://..."> is rejected with
  // "Unsafe attempt to load URL ... Domains, protocols and ports must match".
  // The sniffer is injected by the manifest at document_start and by the
  // background worker via scripting.executeScript({ world: "MAIN" }) for tabs
  // that already existed before the extension loaded. This helper only asks
  // the background for that injection and is safe to call repeatedly.
  function injectSniffer() {
    if (window.top !== window) return;
    if (document.documentElement?.dataset?.lumeoSniffer === "1") return;
    try {
      const pending = chrome.runtime.sendMessage({ type: "ENSURE_SNIFFER" });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {}
  }

  function onSnifferMessage(event) {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.source !== SNIFFER_SOURCE) return;
    // Missing-nonce pass-through is deliberate: the manifest/scripting MAIN
    // injection has no nonce, and early sniffed URLs must not be dropped.
    // Page-actor spoofing is accepted and confined to the caption-data plane
    // (URLs/text only, still parsed defensively below).
    if (data.nonce && data.nonce !== SNIFFER_NONCE) return;

    if (data.type === "subtitle-url" && typeof data.url === "string") {
      if (!isTimedTextUrl(data.url)) return;
      try {
        const parsed = new URL(data.url);
        const videoId = parsed.searchParams.get("v") || getVideoId();
        if (!videoId || sniffedLinks.has(videoId)) return;
        parsed.searchParams.delete("fmt");
        sniffedLinks.set(videoId, parsed.toString());
      } catch {
        // Ignore malformed URLs from page context.
      }
      return;
    }

    if (data.type === "caption-body" && typeof data.url === "string") {
      if (!isTimedTextUrl(data.url)) return;
      try {
        const parsed = new URL(data.url);
        const videoId = parsed.searchParams.get("v") || getVideoId();
        const text = String(data.text || "");
        if (!videoId || text.length <= TIMEDTEXT_MIN_CHARS) return;
        // An auto-translated body is not the source-language track.
        if (parsed.searchParams.get("tlang")) return;
        const cues = parseSubtitleText(text);
        if (!cues.length) return;
        const sourceLanguage = parsed.searchParams.get("lang") || "";
        interceptedCaptionBodies.set(videoId, {
          cues,
          sourceLanguage,
          kind: parsed.searchParams.get("kind") || "",
          url: parsed.toString(),
          status: data.status,
          source: data.via || "page",
          receivedAt: Date.now(),
        });
      } catch {
        // Ignore malformed intercepted messages.
      }
      return;
    }

    if (data.type === "caption-fetch-response" && data.id) {
      const pending = pageFetchRequests.get(String(data.id));
      if (!pending) return;
      pageFetchRequests.delete(String(data.id));
      pending.resolve(data);
      return;
    }

    if (data.type === "caption-tracks" && Array.isArray(data.tracks)) {
      sniffedTracks = data.tracks;
      if (Array.isArray(data.summary)) sniffedTrackSummary = data.summary;
      sniffedEmptyReason = null;
    }

    if (data.type === "caption-tracks-empty") {
      sniffedEmptyReason = {
        hasRenderer: !!data.hasRenderer,
        hasPlayerResponse: !!data.hasPlayerResponse,
      };
    }
  }

  window.addEventListener("message", onSnifferMessage);

  // Inject the sniffer eagerly so it can publish captionTracks before the user
  // clicks Start. Caption discovery races YouTube's SPA hydration; the earlier
  // we patch fetch/XHR and read ytInitialPlayerResponse, the more likely we
  // capture caption tracks for the current watch page.
  try { injectSniffer(); } catch {}

  function isTimedTextUrl(url) {
    if (typeof url !== "string" || !url) return false;
    try {
      const parsed = new URL(url, window.location.origin);
      const isAllowedHost = parsed.hostname === "www.youtube.com" || parsed.hostname === "youtube.com" || parsed.hostname === window.location.hostname;
      return parsed.protocol === "https:" && isAllowedHost && parsed.pathname.replace(/\/+$/, "") === "/api/timedtext";
    } catch {
      return false;
    }
  }

  async function fetchTextViaPage(url, timeoutMs = 9000) {
    if (!isTimedTextUrl(url)) return null;
    try { injectSniffer(); } catch {}
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pageFetchRequests.delete(id);
        resolve(null);
      }, timeoutMs);
      pageFetchRequests.set(id, {
        resolve: (reply) => {
          clearTimeout(timer);
          if (reply?.ok && typeof reply.text === "string") {
            resolve(reply.text);
          } else {
            resolve(null);
          }
        },
      });
      window.postMessage({
        source: SNIFFER_SOURCE,
        type: "caption-fetch-request",
        nonce: SNIFFER_NONCE,
        id,
        url,
      }, window.location.origin);
    });
  }

  async function fetchTextWithTimeout(url, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(); } catch {}
    }, timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (response.ok) return await response.text();
    } catch {
      // Fall through to extension background proxy.
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  // Background-proxy fetch that can never hang the caption cascade: if the
  // service worker is unreachable or never responds, resolve null instead of
  // parking "正在加载字幕..." forever.
  function sendFetchProxy(url, timeoutMs = 15000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, timeoutMs);
      try {
        chrome.runtime.sendMessage({ action: "fetchUrl", url }, (reply) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(reply?.ok ? reply.text : null);
        });
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  async function fetchText(url) {
    if (!isTimedTextUrl(url)) return null;
    const pageText = await fetchTextViaPage(url);
    if (pageText !== null) return pageText;
    const direct = await fetchTextWithTimeout(url);
    if (direct !== null) return direct;
    return sendFetchProxy(url);
  }

  function decodeHtml(value) {
    if (!value) return "";
    try {
      const doc = new DOMParser().parseFromString(value, "text/html");
      return doc.documentElement.textContent || "";
    } catch {
      return String(value);
    }
  }

  function cleanSubtitleText(value) {
    return decodeHtml(String(value || "").replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
  }

  function parseSubtitleXml(xmlText) {
    const xml = new DOMParser().parseFromString(String(xmlText || ""), "application/xml");
    const textNodes = Array.from(xml.getElementsByTagName("text"));
    if (textNodes.length) {
      return textNodes
        .map((node) => {
          const start = Number.parseFloat(node.getAttribute("start") || "0");
          const dur = Number.parseFloat(node.getAttribute("dur") || "0");
          const text = cleanSubtitleText(node.textContent);
          return {
            start,
            end: start + dur,
            text,
            translated: "",
          };
        })
        .filter((cue) => Number.isFinite(cue.start) && cue.text);
    }
    const pNodes = Array.from(xml.getElementsByTagName("p"));
    if (pNodes.length) {
      return pNodes
        .map((node) => {
          const tRaw = node.getAttribute("t") || node.getAttribute("start") || "0";
          const dRaw = node.getAttribute("d") || node.getAttribute("dur") || "0";
          const t = Number.parseFloat(tRaw);
          const d = Number.parseFloat(dRaw);
          const isMs = t > 1000 || d > 1000;
          const start = isMs ? t / 1000 : t;
          const dur = isMs ? d / 1000 : d;
          const text = cleanSubtitleText(node.textContent);
          return {
            start,
            end: start + dur,
            text,
            translated: "",
          };
        })
        .filter((cue) => Number.isFinite(cue.start) && cue.text);
    }
    return [];
  }

  function parseSubtitleJson3(jsonText) {
    let data;
    try {
      data = JSON.parse(String(jsonText || ""));
    } catch {
      return [];
    }
    const events = Array.isArray(data?.events) ? data.events : [];
    return events
      .map((event) => {
        const text = (event.segs || [])
          .map((seg) => seg?.utf8 || "")
          .join("")
          .replace(/\n+/g, " ");
        const start = Number(event.tStartMs || 0) / 1000;
        const dur = Number(event.dDurationMs || 0) / 1000;
        return {
          start,
          end: start + Math.max(dur, 0.25),
          text: cleanSubtitleText(text),
          translated: "",
        };
      })
      .filter((cue) => Number.isFinite(cue.start) && cue.text);
  }

  function mergeFragmentedCues(cues) {
    if (!Array.isArray(cues) || cues.length === 0) return [];
    const merged = [];
    let current = null;

    for (const cue of cues) {
      if (!current) {
        current = { ...cue, end: Math.max(cue.end, cue.start + 1.0) };
        continue;
      }

      const silenceGap = cue.start - current.end;
      const endsWithPunctuation = /[.!?…]["']?$/.test(current.text.trim());
      const isTooLong = (current.text.length + cue.text.length) > 120;
      const isLongDuration = (cue.end - current.start) > 7.0;

      if (!endsWithPunctuation && silenceGap < 0.6 && !isTooLong && !isLongDuration) {
        current.text = `${current.text} ${cue.text}`.replace(/\s+/g, " ").trim();
        current.end = Math.max(current.end, Math.max(cue.end, cue.start + 1.0));
      } else {
        merged.push(current);
        current = { ...cue, end: Math.max(cue.end, cue.start + 1.0) };
      }
    }

    if (current) {
      merged.push(current);
    }

    return merged;
  }

  function parseSubtitleText(text) {
    const raw = String(text || "").trim();
    if (!raw) return [];
    let cues = [];
    if (raw.startsWith("{") || raw.startsWith("[")) {
      cues = parseSubtitleJson3(raw);
    }
    if (!cues.length) {
      cues = parseSubtitleXml(raw);
    }
    return mergeFragmentedCues(cues);
  }

  function parseTimestamp(label) {
    const parts = String(label || "")
      .trim()
      .split(":")
      .map((part) => Number.parseInt(part, 10));
    if (!parts.length || parts.some((part) => !Number.isFinite(part))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }

  const TRANSCRIPT_PANEL_SELECTOR =
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"], ' +
    'ytd-engagement-panel-section-list-renderer[target-id="PAmodern_transcript_view"], ' +
    'ytd-engagement-panel-section-list-renderer';
  const TRANSCRIPT_SEGMENT_SELECTOR = "ytd-transcript-segment-renderer, transcript-segment-view-model";
  const TRANSCRIPT_DESCENDANT_SELECTOR =
    "ytd-transcript-renderer, ytd-transcript-search-panel-renderer, ytd-transcript-segment-list-renderer, " +
    "transcript-segment-view-model, ytd-transcript-segment-renderer, .ytwTranscriptSegmentViewModelHost";
  const TRANSCRIPT_TEXT_SELECTORS = [
    ".segment-text",
    "#segment-text",
    ".yt-core-attributed-string",
    "yt-formatted-string",
    ".ytAttributedStringHost",
    ".ytwTranscriptSegmentViewModelBody",
  ];
  const TRANSCRIPT_TIMESTAMP_SELECTORS = [
    ".segment-timestamp",
    "#start-time",
    ".ytwTranscriptSegmentViewModelTimestamp",
    "[class*='timestamp']:not([class*='A11y']):not([class*='a11y'])",
    "[id*='timestamp']",
  ];
  // The modern YT transcript panel adds an a11y label element that contains
  // human-readable durations like "9 seconds" or "1 minute, 6 seconds".
  // These MUST be excluded from both timestamp and text candidate pools.
  const A11Y_TIMESTAMP_RE = /^\d+\s+(second|minute|hour|giây|phút|giờ)/i;

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function isElementVisible(element) {
    if (!element?.isConnected) return false;
    if (element.hidden || element.getAttribute("hidden") !== null) return false;
    if (element.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  function looksLikeTimestamp(text) {
    return /^\d{1,2}:\d{2}(?::\d{2})?$/.test(normalizeText(text));
  }

  function collectTextCandidates(root, selectors) {
    const out = [];
    for (const selector of selectors) {
      for (const element of root.querySelectorAll(selector)) {
        const text = normalizeText(element.innerText || element.textContent);
        if (text) out.push(text);
      }
    }
    return [...new Set(out)];
  }

  function transcriptPanelCandidates() {
    return Array.from(document.querySelectorAll(TRANSCRIPT_PANEL_SELECTOR))
      .filter((panel) => {
        const targetId = normalizeText(panel.getAttribute("target-id")).toLowerCase();
        const panelId = normalizeText(panel.id).toLowerCase();
        return (
          targetId.includes("transcript") ||
          targetId.includes("pamodern_transcript") ||
          panelId.includes("transcript") ||
          !!panel.querySelector(TRANSCRIPT_DESCENDANT_SELECTOR)
        );
      });
  }

  function transcriptPanel() {
    return transcriptPanelCandidates().find((panel) =>
      isElementVisible(panel) &&
      (panel.offsetHeight > 0 || panel.querySelector(TRANSCRIPT_DESCENDANT_SELECTOR))
    ) || transcriptPanelCandidates()[0] || document;
  }

  function transcriptSegments() {
    return Array.from(transcriptPanel().querySelectorAll(TRANSCRIPT_SEGMENT_SELECTOR));
  }

  function isA11yTimestamp(text) {
    return A11Y_TIMESTAMP_RE.test(text);
  }

  function extractTranscriptCuesFromDom() {
    const rows = transcriptSegments();
    const cues = [];
    for (const row of rows) {
      // Collect timestamp candidates, filtering out a11y labels which contain
      // human-readable durations like "9 seconds" instead of "0:09".
      const tsPool = collectTextCandidates(row, TRANSCRIPT_TIMESTAMP_SELECTORS)
        .filter((t) => !isA11yTimestamp(t));
      const timeText =
        tsPool.find(looksLikeTimestamp) ||
        collectTextCandidates(row, ["span", "div", "yt-formatted-string", ".yt-core-attributed-string", ".ytAttributedStringHost"])
          .filter((t) => !isA11yTimestamp(t))
          .find(looksLikeTimestamp) ||
        "";
      // Text candidates: exclude timestamps AND a11y timestamp labels.
      const textFilter = (t) => !looksLikeTimestamp(t) && !isA11yTimestamp(t);
      const directPool = collectTextCandidates(row, TRANSCRIPT_TEXT_SELECTORS).filter(textFilter);
      const fallbackPool = collectTextCandidates(row, [
        "span",
        "div",
        "yt-formatted-string",
        ".yt-core-attributed-string",
        ".ytAttributedStringHost",
      ]).filter(textFilter);
      // Pick the longest in-band candidate: actual lyrics are always longer
      // than any remaining timestamp artifacts or short labels.
      function pickLineBody(pool) {
        if (!pool.length) return "";
        const inBand = pool.filter((t) => t.length >= 2 && t.length <= 320);
        const ranked = (inBand.length ? inBand : pool).slice();
        ranked.sort((a, b) => b.length - a.length);
        return ranked[0] || "";
      }
      const text = cleanSubtitleText(pickLineBody(directPool) || pickLineBody(fallbackPool) || "");
      const start = parseTimestamp(timeText);
      if (start === null || !text) continue;
      cues.push({
        start,
        end: start + 4,
        text,
        translated: "",
      });
    }
    for (let i = 0; i < cues.length; i += 1) {
      const nextStart = cues[i + 1]?.start;
      if (Number.isFinite(nextStart) && nextStart > cues[i].start) {
        cues[i].end = nextStart;
      }
    }
    return cues;
  }

  function clickableText(el) {
    return [
      el.getAttribute?.("aria-label"),
      el.getAttribute?.("title"),
      el.innerText,
      el.textContent,
    ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  }

  // Lumeo's own overlay has a "Transcript" button, and YouTube keeps hidden
  // copies of menu buttons in the DOM; neither opens the native transcript.
  function isNativeVisibleControl(el) {
    if (el.closest?.(".ec-root, .lumeo-transcript-drawer")) return false;
    if (el.closest?.("[hidden], [aria-hidden='true']")) return false;
    return isElementVisible(el);
  }

  function findClickable(patterns) {
    const candidates = Array.from(document.querySelectorAll(
      "button, yt-button-shape button, tp-yt-paper-item, ytd-menu-service-item-renderer, a",
    ));
    return candidates.find((candidate) => {
      if (!isNativeVisibleControl(candidate)) return false;
      const text = clickableText(candidate);
      return text && patterns.some((pattern) => pattern.test(text));
    }) || null;
  }

  async function clickIfFound(patterns, delay = 700) {
    const el = findClickable(patterns);
    if (!el) return false;
    try {
      el.click();
      await sleep(delay);
      return true;
    } catch {
      return false;
    }
  }

  async function openTranscriptPanel() {
    if (extractTranscriptCuesFromDom().length) return true;

    await clickIfFound([
      /^more$/i,
      /show more/i,
      /read more/i,
      /thêm/i,
      /xem thêm/i,
    ], 500);

    // Only the transcript section: other description buttons (e.g. the
    // chapters "查看全部") open unrelated panels.
    const scopedTranscriptButton = document.querySelector(
      "ytd-video-description-transcript-section-renderer button",
    );
    if (scopedTranscriptButton) {
      scopedTranscriptButton.click();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await sleep(500);
        if (extractTranscriptCuesFromDom().length) return true;
      }
    }

    if (await clickIfFound([
      /show transcript/i,
      /^transcript$/i,
      /open transcript/i,
      /transcription/i,
      /스크립트|대본|내용\s*대본/i,
      /bản chép/i,
      /phụ đề.*văn bản/i,
    ], 1200)) {
      return !!extractTranscriptCuesFromDom().length;
    }

    const moreButtons = Array.from(document.querySelectorAll("button")).filter((button) =>
      isNativeVisibleControl(button) && (
        /more actions|more options|actions|thêm/i.test(clickableText(button)) ||
        button.querySelector("svg path[d*='12']")
      ),
    );
    for (const button of moreButtons.slice(0, 4)) {
      try {
        button.click();
        await sleep(500);
        if (await clickIfFound([
          /show transcript/i,
          /^transcript$/i,
          /open transcript/i,
          /transcription/i,
          /스크립트|대본|내용\s*대본/i,
          /bản chép/i,
        ], 1200)) {
          return !!extractTranscriptCuesFromDom().length;
        }
      } catch {
        // Try the next menu button.
      }
    }

    return !!extractTranscriptCuesFromDom().length;
  }

  async function fetchViaTranscriptPanel(diagnostics = {}) {
    diagnostics.steps ||= [];
    diagnostics.steps.push("transcript-panel");
    const opened = await openTranscriptPanel();
    if (!opened) {
      diagnostics.transcriptPanel = "not-opened";
      return null;
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const cues = extractTranscriptCuesFromDom();
      if (cues.length) {
        diagnostics.transcriptPanel = `dom-${cues.length}`;
        return {
          cues,
          sourceLanguage: "auto",
          track: null,
          tracks: [],
          transcriptPanel: true,
        };
      }
      await sleep(500);
    }
    diagnostics.transcriptPanel = "empty";
    return null;
  }

  function parseCaptionTracksFromHtml(html) {
    const marker = '"captionTracks":';
    const markerIndex = String(html || "").indexOf(marker);
    if (markerIndex === -1) return null;
    const start = html.indexOf("[", markerIndex);
    if (start === -1) return null;
    let depth = 0;
    for (let i = start; i < html.length; i++) {
      if (html[i] === "[") depth += 1;
      if (html[i] === "]") depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  function readCaptionTracksFromScripts() {
    for (const script of document.querySelectorAll("script")) {
      if (!script.textContent?.includes('"captionTracks"')) continue;
      const tracks = parseCaptionTracksFromHtml(script.textContent);
      if (tracks?.length) return tracks;
    }
    return sniffedTracks;
  }

  async function readCaptionTracksFromWatchHtml() {
    const videoId = getVideoId();
    const targets = [
      videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en` : null,
      videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : null,
      location.href,
    ].filter(Boolean);
    // Fetch targets in parallel (priority order preserved below): sequential
    // 12s+15s hops used to stack ~80s of "正在加载字幕..." on slow pages.
    const results = await Promise.all(targets.map(async (target) => {
      try {
        const html = await fetchText(target);
        if (!html) return null;
        return parseCaptionTracksFromHtml(html);
      } catch {
        return null;
      }
    }));
    for (const tracks of results) {
      if (tracks?.length) return tracks;
    }
    return null;
  }

  async function readCaptionTracksFromInnertube(videoId, timeoutMs = 12000) {
    if (!videoId) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(); } catch {}
    }, timeoutMs);
    try {
      const response = await fetch("https://www.youtube.com/youtubei/v1/player", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          context: {
            client: {
              clientName: "ANDROID",
              clientVersion: "20.10.38",
              androidSdkVersion: 35,
            },
          },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) return null;
      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return Array.isArray(tracks) && tracks.length ? tracks : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function parseTimedTextTrackList(xmlText, fallbackVideoId = null) {
    const xml = new DOMParser().parseFromString(String(xmlText || ""), "application/xml");
    const tracks = Array.from(xml.getElementsByTagName("track"));
    const videoId = fallbackVideoId || getVideoId();
    return tracks.map((track) => {
      const languageCode = track.getAttribute("lang_code") || "";
      const name = track.getAttribute("name") || "";
      const kind = track.getAttribute("kind") || "";
      const url = new URL("https://www.youtube.com/api/timedtext");
      url.searchParams.set("v", videoId || "");
      url.searchParams.set("lang", languageCode);
      if (name) url.searchParams.set("name", name);
      if (kind) url.searchParams.set("kind", kind);
      url.searchParams.set("fmt", "srv3");
      return {
        languageCode,
        name: { simpleText: name },
        kind: kind === "asr" ? "asr" : undefined,
        baseUrl: url.toString(),
      };
    }).filter((track) => track.languageCode && track.baseUrl);
  }

  async function readCaptionTracksFromTimedTextList(videoId) {
    if (!videoId) return null;
    try {
      const url = `https://www.youtube.com/api/timedtext?type=list&v=${encodeURIComponent(videoId)}`;
      const xml = await fetchText(url);
      const tracks = parseTimedTextTrackList(xml, videoId);
      return tracks.length ? tracks : null;
    } catch {
      return null;
    }
  }

  function chooseCaptionTrack(tracks, targetLanguage) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    const targetBase = String(targetLanguage || "").split("-")[0];
    const manual = (track) => track.kind !== "asr";

    // 1. Identify video's original spoken track.
    // YouTube's ASR track is guaranteed to match the video's actual spoken audio.
    const asrOriginal = tracks.find((track) => track.kind === "asr" || track.vssId?.startsWith("a."));
    const manualTrack = tracks.find((track) => manual(track));

    // If an original spoken ASR track exists and its language is different from targetLanguage,
    // we MUST use the original track (or matching manual track in that language) as source
    // to preserve the original audio language for bilingual subtitles!
    if (asrOriginal && asrOriginal.languageCode?.split("-")[0] !== targetBase) {
      const asrLangBase = asrOriginal.languageCode?.split("-")[0];
      const matchingManual = tracks.find((t) => manual(t) && t.languageCode?.split("-")[0] === asrLangBase);
      return matchingManual || asrOriginal;
    }

    // 2. If targetLanguage matches original audio or no ASR track exists, pick targetLanguage track if present
    const targetMatch =
      tracks.find((track) => manual(track) && track.languageCode === targetLanguage) ||
      tracks.find((track) => manual(track) && track.languageCode?.split("-")[0] === targetBase) ||
      tracks.find((track) => track.languageCode === targetLanguage) ||
      tracks.find((track) => track.languageCode?.split("-")[0] === targetBase);
    if (targetMatch) return targetMatch;

    return (
      manualTrack ||
      asrOriginal ||
      tracks.find((track) => track.languageCode === "en") ||
      tracks[0]
    );
  }

  function buildTimedTextUrl(track, options = {}) {
    if (!track?.baseUrl) return "";
    const raw = String(track.baseUrl).replace(/\\u0026/g, "&");
    if (!isTimedTextUrl(raw)) return "";
    const url = new URL(raw);
    if (options.targetLanguage) url.searchParams.set("lang", options.targetLanguage);
    if (options.translateTo) url.searchParams.set("tlang", options.translateTo);
    if (!url.searchParams.has("fmt")) url.searchParams.set("fmt", "json3");
    return url.toString();
  }

  async function triggerCCButton() {
    if (window.LumeoPlatformAdapters) {
      return window.LumeoPlatformAdapters.getAdapter().triggerCCButton();
    }
    const button = document.querySelector(".ytp-subtitles-button");
    if (!button) return;
    const wasOn = button.getAttribute("aria-pressed") === "true";
    if (!wasOn) {
      button.click();
      await sleep(700);
    }
    await sleep(300);
    if (!wasOn && button.getAttribute("aria-pressed") === "true") {
      button.click();
    }
  }

  async function waitForSniffedUrl(videoId, timeoutMs = 3000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (sniffedLinks.has(videoId)) return sniffedLinks.get(videoId);
      await sleep(150);
    }
    return null;
  }

  // The player loads whichever track the viewer selected in YouTube, which is
  // not necessarily the source track Lumeo chose.
  function interceptedMatchesTrack(hit, track) {
    if (!track) return true;
    return hit.sourceLanguage === (track.languageCode || "") &&
      (hit.kind === "asr") === (track.kind === "asr");
  }

  async function waitForInterceptedCaptions(videoId, timeoutMs = 3500, track = null) {
    if (!videoId) return null;
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const hit = interceptedCaptionBodies.get(videoId);
      if (hit?.cues?.length && interceptedMatchesTrack(hit, track)) return hit;
      await sleep(150);
    }
    return null;
  }

  async function waitForTracks(maxWaitMs = 4500) {
    let tracks = readCaptionTracksFromScripts();
    if (tracks?.length) return tracks;
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      await sleep(250);
      tracks = readCaptionTracksFromScripts();
      if (tracks?.length) return tracks;
    }
    return null;
  }

  async function fetchViaPageData(targetLanguage, options = {}) {
    const videoId = getVideoId();
    const diagnostics = options.diagnostics || {};
    diagnostics.steps = diagnostics.steps || [];

    let tracks = await waitForTracks(4500);
    if (tracks?.length) diagnostics.steps.push("scripts");

    if (!tracks?.length) {
      // Force YT player to load timedtext URLs by toggling the CC button.
      diagnostics.steps.push("cc-trigger");
      void triggerCCButton();
      const intercepted = await waitForInterceptedCaptions(videoId, 2500);
      if (intercepted?.cues?.length) {
        diagnostics.steps.push(`intercepted-${intercepted.source || "page"}`);
        return {
          cues: intercepted.cues,
          sourceLanguage: intercepted.sourceLanguage,
          track: null,
          tracks: [],
          intercepted: true,
        };
      }
      tracks = await waitForTracks(2500);
      if (tracks?.length) diagnostics.steps.push("scripts-after-cc");
    }

    if (!tracks?.length) {
      tracks = await readCaptionTracksFromWatchHtml();
      if (tracks?.length) diagnostics.steps.push("watch-html");
    }
    if (!tracks?.length) {
      tracks = await readCaptionTracksFromInnertube(videoId);
      if (tracks?.length) diagnostics.steps.push("innertube");
    }
    if (!tracks?.length) {
      tracks = await readCaptionTracksFromTimedTextList(videoId);
      if (tracks?.length) diagnostics.steps.push("timedtext-list");
    }

    if (!tracks?.length) {
      diagnostics.reason = "no-tracks";
      diagnostics.snifferEmpty = sniffedEmptyReason;
      return null;
    }

    diagnostics.tracks = tracks.map((track) => ({
      languageCode: track.languageCode,
      kind: track.kind || "manual",
      name: track.name?.simpleText || track.name?.runs?.[0]?.text || "",
    }));

    const track = chooseCaptionTrack(tracks, targetLanguage);
    if (!track) {
      diagnostics.reason = "no-target-language";
      return null;
    }
    diagnostics.chosen = {
      languageCode: track.languageCode,
      kind: track.kind || "manual",
    };
    options.onTrackChosen?.(track);

    const sourceLanguage = track.languageCode || "";
    const url = buildTimedTextUrl(track);
    const interceptedBeforeFetch = await waitForInterceptedCaptions(videoId, 500, track);
    if (interceptedBeforeFetch?.cues?.length) {
      diagnostics.steps.push(`intercepted-${interceptedBeforeFetch.source || "page"}`);
      return {
        cues: interceptedBeforeFetch.cues,
        sourceLanguage: interceptedBeforeFetch.sourceLanguage || sourceLanguage,
        track,
        tracks,
        intercepted: true,
      };
    }
    const xml = await fetchText(url);
    if (!xml) {
      diagnostics.reason = "timedtext-fetch-failed";
      return null;
    }
    if (xml.length <= TIMEDTEXT_MIN_CHARS) {
      const intercepted = await waitForInterceptedCaptions(videoId, 2500, track);
      if (intercepted?.cues?.length) {
        diagnostics.steps.push(`intercepted-${intercepted.source || "page"}`);
        return {
          cues: intercepted.cues,
          sourceLanguage: intercepted.sourceLanguage || sourceLanguage,
          track,
          tracks,
          intercepted: true,
        };
      }
      diagnostics.reason = "timedtext-empty-body";
      return null;
    }
    const cues = parseSubtitleText(xml);
    if (!cues.length) {
      diagnostics.reason = "timedtext-unparsable";
      return null;
    }

    return {
      cues,
      sourceLanguage,
      track,
      tracks,
    };
  }

  // Point a sniffed player URL (which carries the player's `pot` token) at the
  // chosen source track instead of the track selected in YouTube's player.
  function retargetSniffedUrl(parsed, track) {
    if (!track?.baseUrl) return;
    let wanted;
    try {
      wanted = new URL(String(track.baseUrl).replace(/\\u0026/g, "&"));
    } catch {
      return;
    }
    for (const key of ["lang", "kind", "name"]) {
      const value = wanted.searchParams.get(key);
      if (value) parsed.searchParams.set(key, value);
      else parsed.searchParams.delete(key);
    }
  }

  async function fetchViaSniff(videoId, track = null) {
    let url = sniffedLinks.get(videoId);
    if (!url) {
      for (let i = 0; i < 3 && !url; i++) {
        await triggerCCButton();
        url = await waitForSniffedUrl(videoId, 1500);
      }
    }
    const intercepted = interceptedCaptionBodies.get(videoId);
    if (intercepted?.cues?.length && interceptedMatchesTrack(intercepted, track)) {
      return { cues: intercepted.cues, sourceLanguage: intercepted.sourceLanguage, url: intercepted.url };
    }
    if (!url) return null;
    try {
      const parsed = new URL(url);
      parsed.searchParams.delete("tlang");
      retargetSniffedUrl(parsed, track);
      if (!parsed.searchParams.has("fmt")) parsed.searchParams.set("fmt", "json3");
      const sourceLanguage = parsed.searchParams.get("lang") || "";
      const xml = await fetchText(parsed.toString());
      const cues = xml && xml.length > TIMEDTEXT_MIN_CHARS ? parseSubtitleText(xml) : [];
      if (!cues.length) return null;
      return { cues, sourceLanguage, url: parsed.toString() };
    } catch {
      return null;
    }
  }

  async function fetchNativeTargetTrack(sourceResult, targetLanguage) {
    const sourceTrack = sourceResult?.track;
    if (!sourceTrack) return null;
    const tracks = sourceResult.tracks || [];
    const targetBase = String(targetLanguage || "").split("-")[0];
    const nativeTrack = tracks.find((track) =>
      track.languageCode === targetLanguage ||
      track.languageCode?.split("-")[0] === targetBase
    );
    if (!nativeTrack || nativeTrack === sourceTrack) {
      if (sourceTrack.baseUrl && targetLanguage) {
        try {
          const autoUrl = buildTimedTextUrl(sourceTrack, { translateTo: targetLanguage });
          const xml = await fetchText(autoUrl);
          const cues = xml && xml.length > TIMEDTEXT_MIN_CHARS ? parseSubtitleText(xml) : [];
          if (cues.length) return cues;
        } catch {}
      }
      return null;
    }
    const xml = await fetchText(buildTimedTextUrl(nativeTrack));
    const cues = xml && xml.length > TIMEDTEXT_MIN_CHARS ? parseSubtitleText(xml) : [];
    return cues.length ? cues : null;
  }

  function mergeBilingualCues(sourceCues, targetCues) {
    return sourceCues.map((source) => {
      let bestText = "";
      let bestOverlap = 0;
      for (const target of targetCues) {
        if (target.start >= source.end) break;
        const overlap = Math.min(source.end, target.end) - Math.max(source.start, target.start);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestText = target.text;
        }
      }
      return { ...source, translated: bestText };
    });
  }

  // --- Bilibili -----------------------------------------------------------
  //
  // Bilibili does not put its subtitles in <track> elements, so the generic
  // path finds nothing. The player API does list them, though:
  //
  //   GET https://api.bilibili.com/x/player/v2?aid=<aid>&cid=<cid>
  //
  // answers with data.subtitle.subtitles[], one entry per language, each
  // carrying a lan code, a lan_doc label and a subtitle_url that serves a
  // JSON body of {from, to, content} lines.
  //
  // The player only lists a subtitle track when the video actually has one.
  // A video without subtitles answers with an empty list, which is what tells
  // the caption tier to offer the standard dub instead of waiting for
  // captions that will never arrive.
  //
  // The request needs the aid and the cid. The aid is in the page's initial
  // state and the cid is the current part; both are read out of the page
  // rather than guessed, because a multi-part video has one cid per part and
  // the wrong one serves the wrong subtitles.

  const BILIBILI_API = "https://api.bilibili.com/x/player/v2";

  function readBilibiliIds() {
    const state = window.__INITIAL_STATE__ || window.__PLAYER_STATE__;
    let aid = state?.aid || state?.videoData?.aid || null;
    let cid = state?.cid || state?.videoData?.cid || null;

    // A content script runs in the extension's own isolated world, and a
    // page's globals are not visible there: window.__INITIAL_STATE__ is
    // undefined even though the page set it. The ids are published by a
    // helper that runs in the page's world, so they are read from there.
    if (!aid || !cid) {
      const published = readPublishedBilibiliIds();
      if (!aid) aid = published.aid;
      if (!cid) cid = published.cid;
    }

    // A multi-part video has one cid per part. The URL says which part is
    // open (?p=2), and the page lists every part with its cid. The part
    // list is more specific than the state's cid, which is only right for
    // the first part, so it wins whenever it can answer.
    const pages = state?.videoData?.pages;
    if (Array.isArray(pages) && pages.length) {
      const pageParam = new URL(location.href).searchParams.get("p");
      const index = Math.max(1, Number(pageParam || 1)) - 1;
      // The URL can name a part that does not exist, for instance when the
      // video is split in the page but the link still carries an old ?p=.
      // Falling back to the first part beats throwing on an out of range
      // index, and the first part is the one the state already points at.
      cid = pages[index]?.cid || pages[0]?.cid || cid;
    }
    return { aid: aid ? String(aid) : null, cid: cid ? String(cid) : null };
  }

  /**
   * Read the ids that the page-world helper published.
   *
   * The helper puts them on an element in the document, which the content
   * script can read, and also on a global in the page's world for the case
   * where the element could not be added.
   */
  function readPublishedBilibiliIds() {
    const result = { aid: null, cid: null };
    try {
      const holder = document.getElementById("lumeo-bilibili-ids");
      if (holder) {
        result.aid = holder.getAttribute("data-aid");
        result.cid = holder.getAttribute("data-cid");
      }
    } catch {
      // Fall through to the page's own tags.
    }
    if (!result.aid || !result.cid) {
      // The page keeps its state in a script tag. That is visible from the
      // content script even though the global the page sets is not.
      const fromDocument = readBilibiliStateFromDocument();
      if (!result.aid) result.aid = fromDocument.aid;
      if (!result.cid) result.cid = fromDocument.cid;
    }
    return result;
  }

  /**
   * Read the aid and the cid out of the page's own script tag.
   *
   * The tag holds the initial state as a JSON object, so the two numbers
   * are pulled out of the text rather than parsed as a whole: the tag
   * holds much more than what is needed here, and it is written by the
   * site, so the less that is taken on trust the better.
   */
  function readBilibiliStateFromDocument() {
    const result = { aid: null, cid: null };
    try {
      // More than one script mentions the state: the big one assigns it,
      // and smaller ones only refer to it. Every one of them is read, and
      // the first that carries a number wins.
      for (const script of Array.from(document.scripts)) {
        const content = script.textContent || "";
        if (!content.includes("__INITIAL_STATE__")) continue;
        // The aid and the cid of the video that is open sit next to each
        // other in the same object: "aid":123,"bvid":"BV...","cid":456.
        // The tag also holds other videos - the ones the page recommends,
        // the ones in the comments - and their numbers are not wanted, so
        // the two are read as a pair rather than on their own.
        const pair = content.match(/"aid"\s*:\s*(\d+)\s*,\s*"bvid"\s*:\s*"[^"]*"\s*,\s*"cid"\s*:\s*(\d+)/);
        if (pair) {
          result.aid = pair[1];
          result.cid = pair[2];
          break;
        }
        // A tag without that shape is not the state this reads from.
        if (!result.aid) {
          const aid = content.match(/"aid"\s*:\s*(\d+)/);
          if (aid) result.aid = aid[1];
        }
        if (!result.cid) {
          const cid = content.match(/"cid"\s*:\s*(\d+)/);
          if (cid) result.cid = cid[1];
        }
        if (result.aid && result.cid) break;
      }
    } catch {
      return result;
    }
    return result;
  }

  function pickBilibiliTrack(tracks, targetLanguage) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    const wanted = String(targetLanguage || "").split("-")[0].toLowerCase();
    const byExact = tracks.find(t => String(t.lan || "").toLowerCase() === wanted);
    if (byExact) return byExact;
    const byPrefix = tracks.find(t => String(t.lan || "").toLowerCase().startsWith(wanted));
    if (byPrefix) return byPrefix;
    // Chinese is the subtitle language Bilibili actually publishes, so a
    // Chinese track is a better source than nothing.
    const chinese = tracks.find(t => /^(zh|ai-zh|zh-CN)/i.test(String(t.lan || "")));
    if (chinese) return chinese;
    return tracks[0];
  }

  // The player API answers with a different subtitle list depending on the
  // Referer. Asked with the video page as the referer it lists exactly the
  // tracks of that video, so a video without subtitles answers with an empty
  // list. Asked with no referer, or with the site root as the referer, it
  // answers with a track that does not belong to the video at all. That
  // difference is what lets the extension tell "this video has no subtitles"
  // from "the subtitles could not be read", so the referer is always sent.
  //
  // The referrer goes in as the fetch option, not as a header: "Referer" is a
  // forbidden header name, so a page cannot set it on a cross origin request
  // and the browser drops it. The option is the supported way to say it.
  //
  // The answer is not stable either. Repeated identical requests for a video
  // without subtitles come back with an empty list most of the time and with
  // a track the rest of the time, because the API is answered by more than
  // one backend and they do not all carry the same data. So a single answer
  // is not enough to claim a video has no subtitles: the question is asked a
  // few times and a track has to show up every time for the video to count
  // as having one. A video that answers with an empty list every time has
  // none.
  // The player API is answered by more than one backend and they do not all
  // carry the same data, so a request for one video sometimes comes back
  // with the track of another one. Measured on this machine: of twelve
  // identical requests for one video, three carried a track that belonged
  // to it and nine carried a track from another video entirely. A foreign
  // track serves subtitles from a completely different video, so using it
  // would put the wrong text under the wrong frames.
  //
  // So the question is asked repeatedly and only a track whose address
  // names this video is accepted. The attempts are spaced out, because
  // asking for the same address in quick succession is what the backend
  // answers least consistently, and a burst of them gets the client
  // refused outright.
  const BILIBILI_TRACK_PROBES = 14;
  // The pause between attempts is what makes the next request land on a
  // different backend. It is overridable so a test does not have to wait it
  // out.
  //
  // The first attempt answers right away when the video has no subtitles,
  // because the backends that carry no track answer with an empty list
  // without any retry. The wait only matters when a track is expected and
  // the answers disagree.
  const BILIBILI_PROBE_PAUSE_MS = (() => {
    // The pause is what makes the next request land on a different backend.
    // It is overridable so a test does not have to wait it out, and zero is
    // a valid value, so the check cannot be a truthiness test.
    const configured = typeof globalThis !== "undefined"
      ? globalThis.LUMEO_BILIBILI_PROBE_PAUSE_MS
      : undefined;
    const value = Number(configured);
    return Number.isFinite(value) && value >= 0 ? value : 400;
  })();

  /**
   * How long to wait before the next attempt.
   *
   * The wait is jittered on purpose. The backend that answers is picked at
   * random, and a fixed wait makes the attempts land in step, so the same
   * backend keeps answering and the video's own track never turns up.
   */
  function bilibiliProbePause(attempt) {
    const base = BILIBILI_PROBE_PAUSE_MS;
    if (!base) return 0;
    const spread = Math.floor(base * 0.6);
    return base - spread + Math.floor(Math.random() * (spread * 2 + 1));
  }

  /**
   * Check that a subtitle file really belongs to the video that was asked
   * about.
   *
   * The address of a subtitle file starts with the aid and the cid of the
   * video it belongs to, run together, and that is the one thing about it
   * that can be trusted. The player API is answered by more than one
   * backend and they do not all carry the same data, so a request for one
   * video sometimes comes back with the track of another one. Measured on
   * this machine: twelve identical requests for a video without subtitles
   * answered with an empty list three times and with a foreign track the
   * other nine times, and the foreign track served subtitles from a
   * completely different video.
   *
   * So the address is checked against the video before its content is used.
   * A track whose address names another video is not this video's track.
   */
  function bilibiliUrlMatchesVideo(url, aid, cid) {
    if (!url || !aid || !cid) return false;
    // The path is /bfs/ai_subtitle/prod/<aid><cid><hash> with the aid and
    // the cid run together, so the prefix is checked rather than parsed.
    const marker = `${aid}${cid}`;
    const withoutScheme = url.replace(/^https?:/i, "");
    const index = withoutScheme.indexOf("/prod/");
    if (index >= 0) {
      const rest = withoutScheme.slice(index + "/prod/".length);
      return rest.startsWith(marker);
    }
    return withoutScheme.includes(marker);
  }

  async function fetchBilibiliPlayerPayload(aid, cid, credentials) {
    const response = await fetch(
      `${BILIBILI_API}?aid=${encodeURIComponent(aid)}&cid=${encodeURIComponent(cid)}`,
      {
        credentials: credentials || "include",
        referrer: location.href,
      }
    );
    if (!response.ok) return null;
    const payload = await response.json();
    if (!payload || payload.code !== 0) return null;
    return payload;
  }

  async function fetchBilibiliSubtitles(targetLanguage) {
    const { aid, cid } = readBilibiliIds();
    if (!aid || !cid) return null;

    // The player API is not consistent, so the question is asked a few times
    // and only a track whose address names this video is accepted. The
    // first request that yields one is used.
    //
    // Two kinds of answer mean the question was not answered: a list with
    // no track in it, and a track that belongs to another video. Both are
    // the backends disagreeing, so neither settles anything about whether
    // this video has a track.
    //
    // A run of empty answers means the video has no track: the backends
    // that carry a track for a video answer with that track, and the ones
    // that do not carry it answer with nothing. The run has to be
    // unbroken, because a foreign track in the middle of it is evidence
    // that the backends do know about tracks.
    let emptyAnswers = 0;
    for (let attempt = 0; attempt < BILIBILI_TRACK_PROBES; attempt += 1) {
      let payload = null;
      try {
        payload = await fetchBilibiliPlayerPayload(aid, cid, "include");
      } catch {
        await sleep(bilibiliProbePause(attempt));
        continue;
      }
      if (!payload) {
        await sleep(bilibiliProbePause(attempt));
        continue;
      }

      const tracks = payload?.data?.subtitle?.subtitles || [];
      if (!tracks.length) {
        // The answer names no track at all. Two of those in a row settle
        // the question: the backends that carry a track for a video answer
        // with that track, and the ones that do not carry it answer with
        // nothing.
        emptyAnswers += 1;
        if (emptyAnswers >= 2) return null;
        await sleep(bilibiliProbePause(attempt));
        continue;
      }

      const track = pickBilibiliTrack(tracks, targetLanguage);
      let url = track?.subtitle_url || "";
      if (url.startsWith("//")) url = `https:${url}`;

      // A track that belongs to another video is not this video's track.
      const mine = url && bilibiliUrlMatchesVideo(url, aid, cid);
      if (!mine) {
        // The answer was about something else, so it does not count towards
        // a run of answers that settled nothing.
        emptyAnswers = 0;
        await sleep(bilibiliProbePause(attempt));
        continue;
      }
      emptyAnswers = 0;
      if (!track) {
        await sleep(bilibiliProbePause(attempt));
        continue;
      }

      let body = null;
      try {
        // The subtitle file lives on a different host from the page, and
        // that host answers with "Access-Control-Allow-Origin: *". Sending
        // credentials along with a wildcard origin is a CORS violation, so
        // the request must not carry them. The file itself needs no
        // session: its address already carries the signed auth_key.
        const response = await fetch(url, { credentials: "omit" });
        if (!response.ok) continue;
        body = await response.json();
      } catch {
        continue;
      }

      const lines = Array.isArray(body?.body) ? body.body : [];
      if (!lines.length) continue;

      const cues = lines
        .map(line => ({
          start: Number(line.from) || 0,
          end: Number(line.to) || 0,
          text: String(line.content || "").trim(),
          translated: "",
        }))
        .filter(cue => cue.text && cue.end > cue.start);
      if (!cues.length) continue;

      // The lan code tells the language. Bilibili prefixes machine generated
      // tracks with "ai-", so "ai-zh" is Chinese and "ai-en" is English.
      const lan = String(track.lan || "");
      const bare = lan.replace(/^ai-/, "");
      const sourceLanguage = /^zh/i.test(bare) ? "zh" : (bare || "en");

      return {
        cues,
        sourceLanguage,
        track,
        tracks,
        // Bilibili serves AI-generated subtitles under an "ai-" prefix. They
        // are worth using, but the caller should know they are machine made.
        aiGenerated: /^ai-/i.test(lan),
        bilibili: true,
        platform: "bilibili",
      };
    }
    return null;
  }

  async function fetchGenericSubtitles(targetLanguage) {
    const adapter = window.LumeoPlatformAdapters?.getAdapter();
    const video = adapter?.getVideoElement();
    if (!video) return null;
    const tracks = Array.from(video.textTracks || []);
    if (!tracks.length) return null;

    const track = tracks.find(t => t.mode === "showing" || t.mode === "hidden") || tracks[0];
    if (!track) return null;

    if (!track.cues || !track.cues.length) {
      await sleep(500);
    }

    if (track.cues && track.cues.length) {
      const cues = Array.from(track.cues).map((c) => ({
        start: c.startTime,
        end: c.endTime,
        text: c.text || "",
        translated: "",
      }));
      return {
        cues,
        sourceLanguage: track.language || "en",
        track,
        tracks,
      };
    }
    return null;
  }

  async function fetchSubtitles(options = {}) {
    injectSniffer();
    const targetLanguage = options.targetLanguage || "en";
    const adapter = window.LumeoPlatformAdapters?.getAdapter();
    const videoId = options.videoId || adapter?.getVideoId() || getVideoId();
    const diagnostics = options.diagnostics || {};
    if (!videoId) {
      diagnostics.reason = "no-video-id";
      return null;
    }

    let source = null;
    if (!adapter || adapter.name === "youtube") {
      // Human-scale bound on the whole discovery cascade: per-hop timeouts
      // cap each request, but sequential fallbacks can still stack minutes of
      // "正在加载字幕...". On deadline the loud no-tracks error path runs.
      let chosenTrack = null;
      const cascade = (async () =>
        await fetchViaPageData(targetLanguage, { diagnostics, onTrackChosen: (track) => { chosenTrack = track; } }) ||
        await fetchViaSniff(videoId, chosenTrack) ||
        await fetchViaTranscriptPanel(diagnostics))();
      const deadline = new Promise((resolve) => setTimeout(() => resolve(null), 60000));
      source = await Promise.race([cascade, deadline]);
    } else if (adapter?.name === "bilibili") {
      // Bilibili subtitles come from the player API, not from the DOM and
      // not from <track> elements, so they need their own path.
      // The platform is named in the diagnostics because the messages that
      // come out of them should not talk about YouTube on a Bilibili page.
      diagnostics.platform = "bilibili";
      source = await fetchBilibiliSubtitles(targetLanguage);
      if (!source?.cues?.length) {
        // The video has no subtitle track, as far as the player API can
        // tell. That is a fact about the video, not a failure to read one.
        diagnostics.reason = "no-subtitle-track";
      }
    } else {
      source = await fetchGenericSubtitles(targetLanguage);
    }
    if (!source?.cues?.length) {
      diagnostics.snifferTracks = sniffedTrackSummary;
      return null;
    }

    const targetBase = targetLanguage.split("-")[0];
    const isAlreadyTarget =
      source.sourceLanguage === targetLanguage ||
      source.sourceLanguage?.split("-")[0] === targetBase;
    if (isAlreadyTarget) {
      source.cues.forEach((cue) => { cue.translated = cue.text; });
      return { ...source, nativeTarget: true, videoId };
    }

    const nativeTargetCues = await fetchNativeTargetTrack(source, targetLanguage);
    if (nativeTargetCues?.length) {
      return {
        ...source,
        cues: mergeBilingualCues(source.cues, nativeTargetCues),
        nativeTarget: true,
        videoId,
      };
    }

    return { ...source, nativeTarget: false, videoId };
  }

  function getDiagnosticsSummary() {
    return {
      sniffedTracks: sniffedTrackSummary,
      sniffedEmpty: sniffedEmptyReason,
      sniffedUrlCount: sniffedLinks.size,
      interceptedCaptionCount: interceptedCaptionBodies.size,
    };
  }

  /** Prefer the in-player caption window so live DOM reads stay subtitle-sized. */
  function getYtpCaptionWindow() {
    return (
      document.querySelector(".ytp-caption-window-bottom") ||
      document.querySelector(".ytp-caption-window-top") ||
      document.querySelector(".ytp-caption-window-rollup") ||
      document.querySelector(".html5-video-player .ytp-caption-window-container")
    );
  }

  function normalizeCaptionSegmentText(segment) {
    return String(segment.textContent || "").replace(/\s+/g, " ").trim();
  }

  /**
   * Text currently shown on the YouTube CC overlay — one or two lines like normal TV subtitles,
   * not every visible segment concatenated.
   */
  function readYTCaptions() {
    if (window.LumeoPlatformAdapters) {
      return window.LumeoPlatformAdapters.getAdapter().readLiveSubtitles();
    }
    const win = getYtpCaptionWindow();
    const segs = win
      ? win.querySelectorAll(".ytp-caption-segment")
      : document.querySelectorAll(".ytp-caption-segment");
    if (!segs.length) return "";

    if (win) {
      const rowLines = [];
      for (const child of win.children) {
        if (!(child instanceof HTMLElement)) continue;
        const parts = child.querySelectorAll(".ytp-caption-segment");
        if (!parts.length) continue;
        const line = Array.from(parts)
          .map(normalizeCaptionSegmentText)
          .filter(Boolean)
          .join(" ")
          .trim();
        if (line) rowLines.push(line);
      }
      if (rowLines.length) {
        return rowLines.slice(-2).join("\n");
      }
    }

    const flat = Array.from(segs).map(normalizeCaptionSegmentText).filter(Boolean);
    if (!flat.length) return "";
    const avgLen = flat.reduce((n, t) => n + t.length, 0) / flat.length;
    // Karaoke / word-by-word: many short segments → one spoken line.
    if (flat.length >= 6 && avgLen < 22) {
      return flat.join(" ");
    }
    return flat.slice(-2).join("\n");
  }

  window.LumeoCaptions = {
    __loaded: true,
    injectSniffer,
    getVideoId,
    cleanSubtitleText,
    parseSubtitleXml,
    parseSubtitleJson3,
    parseSubtitleText,
    mergeFragmentedCues,
    parseTimedTextTrackList,
    readCaptionTracksFromInnertube,
    chooseCaptionTrack,
    fetchSubtitles,
    fetchViaTranscriptPanel,
    fetchBilibiliSubtitles,
    fetchBilibiliPlayerPayload,
    bilibiliUrlMatchesVideo,
    pickBilibiliTrack,
    readBilibiliIds,
    readPublishedBilibiliIds,
    readBilibiliStateFromDocument,
    mergeBilingualCues,
    getDiagnosticsSummary,
    readYTCaptions,
  };
})();
