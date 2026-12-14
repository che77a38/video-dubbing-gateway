// Lumeo — background service worker.
// Single source of truth for session state across the Options page and the
// content script.
//
// Content script owns the WebRTC PeerConnection lifecycle for the
// Standard / Realtime dubbing pipelines, and the timedtext fetch loop for the
// Caption pipeline. Background glues them: ensureContentScript(tabId) makes
// Start work without a refresh, state.* is the canonical snapshot, and
// CONTENT_UPDATE_* pushes to the active YT tab.
//
// Inherits the Echoly v0.2.1 state machine (2026-05-08 baseline) and extends
// it with Caption-tier scaffolding for the v2.0 merge.

import "./lib/browser-api.js";
import "./lib/languages.js";
import "./services/providers.js";
import "./services/translate.js";

const browserApi = globalThis.LumeoBrowserApi;

const DEFAULT_SETTINGS = {
  tier: "caption",
  targetLanguage: "en",
  translateProvider: "google-free",
  sttProvider: "none",
  captionTtsProvider: "off",
  dubProvider: "kyma",
  realtimeProvider: "kyma-realtime",
  openaiKey: "",
  openaiModel: "gpt-4o-mini",
  geminiKey: "",
  geminiModel: "gemini-3.5-flash-lite",
  openRouterKey: "",
  openRouterModel: "openrouter/free",
  groqApiKey: "",
  groqModel: "openai/gpt-oss-120b",
  // Reserved provider fields stay in settings so Options/storage migrations do
  // not churn while the corresponding registry entries remain coming-soon.
  huggingFaceToken: "",
  hfModel: "",
  googleCloudKey: "",
  libreTranslateUrl: "",
  libreTranslateKey: "",
  sonioxApiKey: "",
  elevenLabsKey: "",
  minimaxKey: "",
  replicateKey: "",
  translationContext: "",
  realtimeVoice: "marin",
  // Standard tier (Minimax chunked pipeline). Default voice is Magnetic Man,
  // the male voice Son ranked highest in the 2026-05-08 listening test.
  standardVoice: "English_magnetic_voiced_man",
  originalVolume: 18,
  voiceVolume: 100,
  showSource: true,
  showSourceSub: true,
  showTranslatedSub: true,
  muteOriginal: false,
  fontSize: 22,
  bottomOffset: 14,
  highContrast: false,
  layoutPreset: "stacked",
  subBackgroundOpacity: 75,
  subShadowStyle: "drop-shadow",
  kymaKey: "",
  customProxyBaseUrl: "",
  customProxyApiKey: "",
  customProxyModelId: "",
  customTtsPreset: "custom",
  customTtsBaseUrl: "",
  customTtsApiKey: "",
  customTtsVoiceId: "",
  customTtsModelId: "",
  subtitleOrder: "translation-top",
  secondaryLanguage: "original",
  autoStart: false,
  smartSkipNative: false,
  autoPauseOnHover: false,
  navHotkeys: false,
  ttsSpeedMode: "auto",
  ttsSpeed: 1.0,
  // --- Self-hosted dubbing gateway ---
  // Base URL of the gateway that serves /audio/transcriptions,
  // /chat/completions and /audio/speech. When empty the extension falls back
  // to Kyma. Set it to e.g. "http://192.168.1.20:8000/v1".
  gatewayBaseUrl: "",
  // A second address for the same gateway. When the two are on different
  // networks — one over a tunnel and one on the machine's own network —
  // the nearer one is much faster, and which one that is changes with
  // where the browser is. The gateway answers on both, and the quicker
  // answer is the one that is used.
  gatewayFallbackBaseUrl: "",
  // Bearer token for the gateway (only needed when REQUIRE_AUTH=1).
  gatewayToken: "",
  // Model ids sent to the gateway. The gateway rewrites them for the
  // upstream provider, so placeholders are fine.
  gatewayTranslateModel: "gemini-3.5-flash-lite",
  gatewaySpeechModel: "minimax-speech-turbo",
  gatewaySttModel: "whisper-v3-turbo",
};

const DEFAULT_SESSION_STATE = {
  running: false,
  connecting: false,
  paused: false,
  tabId: null,
  status: "Ready",
  errorMessage: "",
  errorCode: "",
  missingProviders: [],
  slotsMissingKeys: [],
};
// The tab owns the pipeline. Only its ID is saved across background restarts.
const state = { ...DEFAULT_SESSION_STATE, ...DEFAULT_SETTINGS };

// Storage access level left default so Content Scripts on YouTube can read/write
// persistent user preferences (layout, font size, subtitle styles) and receive onChanged.

let sonioxWs = null;
let sonioxTabId = null;

function snapshot() {
  return { ...state };
}

const SENSITIVE_KEY_FIELDS = [
  "openaiKey", "geminiKey", "openRouterKey", "groqApiKey",
  "customProxyApiKey", "customTtsApiKey",
  "huggingFaceToken", "googleCloudKey", "libreTranslateKey",
  "sonioxApiKey", "elevenLabsKey", "minimaxKey", "replicateKey",
  "kymaKey", "gatewayToken"
];

// Fields a content script may write back. Provider selection and every key or
// endpoint field stay background-owned so a YouTube tab cannot switch the
// active provider and then ask the background for a different stored key.
const CONTENT_WRITABLE_SETTINGS = new Set([
  "targetLanguage",
  "sttProvider",
  "captionTtsProvider",
  "standardVoice",
  "realtimeVoice",
  "originalVolume",
  "voiceVolume",
  // The active mode (Caption Free / Standard Dub / Realtime Dub) is a user
  // preference, not a credential: a content script may switch it, but only
  // among the three known tiers.
  "tier",
]);

function providerKeyFieldsForSettings(fullSettings) {
  const safe = { ...(fullSettings || {}) };
  const providerRegistry = globalThis.LumeoProviders;
  const neededKeys = new Set();

  if (providerRegistry) {
    const tier = ["caption", "standard", "realtime"].includes(safe.tier) ? safe.tier : "caption";
    for (const slot of providerRegistry.slotsForMode(tier)) {
      const provider = providerRegistry.selectedProviderForSlot(slot.id, safe);
      if (provider) {
        for (const kf of providerRegistry.keyFieldsForProvider(provider.id)) {
          neededKeys.add(kf);
        }
      }
    }
  } else {
    if (safe.tier === "standard" || safe.tier === "realtime") neededKeys.add("kymaKey");
    if (safe.translateProvider === "openai" || safe.captionTtsProvider === "openai-tts") neededKeys.add("openaiKey");
    if (safe.translateProvider === "gemini") neededKeys.add("geminiKey");
    if (safe.translateProvider === "groq" || safe.sttProvider === "groq-whisper") neededKeys.add("groqApiKey");
    if (safe.translateProvider === "openrouter") neededKeys.add("openRouterKey");
    if (safe.translateProvider === "custom-gateway") neededKeys.add("customProxyApiKey");
    if (safe.captionTtsProvider === "custom-voice-engine") neededKeys.add("customTtsApiKey");
    if (safe.captionTtsProvider === "google-cloud") neededKeys.add("googleCloudKey");
    if (safe.sttProvider === "soniox") neededKeys.add("sonioxApiKey");
  }

  return neededKeys;
}

function pruneSettingsForContent(fullSettings, options = {}) {
  const safe = { ...(fullSettings || {}) };
  const includeActiveKeys = options.includeActiveKeys !== false;
  const neededKeys = includeActiveKeys ? providerKeyFieldsForSettings(safe) : new Set();

  for (const k of SENSITIVE_KEY_FIELDS) {
    if (!neededKeys.has(k)) {
      safe[k] = "";
    }
  }
  return safe;
}

function filterContentSettings(partial) {
  const filtered = {};
  if (!partial || typeof partial !== "object" || Array.isArray(partial)) return filtered;

  for (const [key, value] of Object.entries(partial)) {
    if (!CONTENT_WRITABLE_SETTINGS.has(key)) continue;

    if (key === "originalVolume" || key === "voiceVolume") {
      const volume = Number(value);
      if (Number.isFinite(volume)) filtered[key] = Math.max(0, Math.min(100, Math.round(volume)));
      continue;
    }
    if (key === "tier") {
      if (["caption", "standard", "realtime"].includes(value)) filtered[key] = value;
      continue;
    }
    if (typeof value === "string") {
      filtered[key] = value.slice(0, 200);
    }
  }

  return filtered;
}

globalThis.LumeoBackground = {
  pruneSettingsForContent,
  providerKeyFieldsForSettings,
  filterContentSettings,
  ensureSniffer,
  isYouTubeUrl,
};

async function relayToContent(tabId, message, retries = 3) {
  if (!tabId) throw new Error("没有可转发的活动标签页。");
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await browserApi.sendTabMessage(tabId, message);
    } catch (err) {
      const isTransient = /message port closed|could not establish connection|receiving end does not exist/i.test(err?.message || "");
      if (isTransient && attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

function isAllowedCaptionFetchUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname !== "youtube.com" && !parsed.hostname.endsWith(".youtube.com")) return false;
    return parsed.pathname === "/api/timedtext";
  } catch {
    return false;
  }
}

function isYouTubeSender(sender) {
  const pageUrl = sender?.tab?.url || sender?.url || "";
  try {
    const parsed = new URL(pageUrl);
    return parsed.protocol === "https:" &&
      (parsed.hostname === "youtube.com" || parsed.hostname.endsWith(".youtube.com"));
  } catch {
    return false;
  }
}

// Self-hosting build: the extension may run on any http(s) page (Bilibili,
// local file players, course sites, ...). The tab id check in the message
// handlers below is what actually scopes a message to its tab, so the host
// allow-list is deliberately wide here.
function isTrustedPageSender(sender) {
  const pageUrl = sender?.tab?.url || sender?.url || "";
  try {
    const parsed = new URL(pageUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Whether a tab owns the live session.
 *
 * Any page on the internet may talk to the background, so a request that
 * the background makes on a page's behalf has to be checked against the
 * tab that is actually running the session. Otherwise a page could borrow
 * the extension to reach the gateway.
 */
function ownsSession(sender) {
  const tabId = sender?.tab?.id;
  if (!tabId || !state.tabId || tabId !== state.tabId) return false;
  return !!(state.running || state.connecting);
}

/**
 * Whether a URL is one the gateway may be asked for.
 *
 * Only the three calls the extension makes, on the host that is configured
 * as the gateway. The address comes from the background's own settings,
 * so a page cannot point the extension at a host of its choosing.
 */
function isAllowedGatewayUrl(url) {
  // The voice engine may be pointed at the gateway as well, and that
  // address is a separate setting. Both are allowed, so a user who wants
  // the gateway to speak only has to fill in one of them.
  const bases = [
    String(state.gatewayBaseUrl || "").trim().replace(/\/+$/, ""),
    String(state.gatewayFallbackBaseUrl || "").trim().replace(/\/+$/, ""),
    String(state.customTtsBaseUrl || "").trim().replace(/\/+$/, ""),
  ].filter(Boolean);
  if (!bases.length) return false;
  try {
    const parsed = new URL(url);
    const allowed = bases
      .map((base) => new URL(base))
      .find((candidate) => candidate.origin === parsed.origin);
    if (!allowed) return false;
    // The base carries the version prefix, so the path is compared after
    // taking it off.
    const prefix = allowed.pathname.replace(/\/+$/, "");
    const path = parsed.pathname.startsWith(prefix)
      ? parsed.pathname.slice(prefix.length)
      : parsed.pathname;
    return [
      "/audio/transcriptions",
      "/audio/transcriptions/segments",
      "/audio/transcribe-and-translate",
      "/chat/completions",
      "/audio/speech",
      "/voices",
    ].includes(path);
  } catch {
    return false;
  }
}

/**
 * Make a request to the gateway on behalf of a content script.
 *
 * A content script cannot reach the gateway itself: the gateway answers
 * with no CORS headers, because it was written to be called by something
 * that is not a web page, and a page on another site may not read a
 * response from it. The background can, because it holds the host
 * permissions, so the request is made here and the answer handed back.
 *
 * The body travels as an array of bytes rather than as text, because the
 * voice comes back as audio.
 */
// The requests that are in flight, so one that is given up on can be
// stopped. Without this the background keeps waiting on a request nobody
// is waiting for any more.
const inFlightRequests = new Map();

// Which of the two addresses of the gateway answers the quicker.
//
// A gateway that is reached over a tunnel and one that is reached on the
// machine's own network answer at very different speeds, and which is
// quicker depends on where the browser is. Both are asked at the same
// time and the quicker answer is kept.
//
// The answer is remembered for a while, because the point of it is to
// save time and asking again on every request would cost more than it
// saves.
let preferredGatewayBase = null;
let preferredGatewayAt = 0;
const GATEWAY_PREFERENCE_MS = 5 * 60 * 1000;
let gatewayProbe = null;

/**
 * Ask both addresses of the gateway at the same time and keep the one
 * that answers first.
 *
 * The request that is made is a cheap one: the gateway's own health
 * check. Nothing is spoken and nothing is recognised.
 */
async function probeGatewayBases() {
  const bases = [
    String(state.gatewayBaseUrl || "").trim().replace(/\/+$/, ""),
    String(state.gatewayFallbackBaseUrl || "").trim().replace(/\/+$/, ""),
  ].filter(Boolean);
  if (bases.length < 2) {
    preferredGatewayBase = bases[0] || null;
    preferredGatewayAt = Date.now();
    return preferredGatewayBase;
  }
  if (gatewayProbe) return gatewayProbe;
  gatewayProbe = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const answers = await Promise.all(
        bases.map(async (base) => {
          const started = Date.now();
          try {
            const response = await globalThis.fetch(`${base}/health`, {
              method: "GET",
              signal: controller.signal,
              cache: "no-store",
            });
            if (!response.ok) return null;
            return { base, ms: Date.now() - started };
          } catch (err) {
            return null;
          }
        }),
      );
      const reached = answers.filter(Boolean).sort((a, b) => a.ms - b.ms);
      const winner = reached[0]?.base || bases[0];
      preferredGatewayBase = winner;
      preferredGatewayAt = Date.now();
      return winner;
    } finally {
      clearTimeout(timer);
      gatewayProbe = null;
    }
  })();
  return gatewayProbe;
}

/**
 * Write down which road the requests took and how long they took.
 *
 * The two roads are not the same speed for everybody: the road through
 * the tunnel is slow for a machine on the same network, and fast for one
 * that is not. Which one is in use, and how long it takes, is the
 * answer to "why is it slow" — and it cannot be guessed, because the
 * person asking and the person answering are not in the same place.
 */
const roadUsage = new Map();

function noteWhichRoadWasUsed(url, ms, afterFailure) {
  try {
    const road = roadNameOf(url);
    if (!road) return;
    const found = roadUsage.get(road) || { requests: 0, totalMs: 0, switched: 0 };
    found.requests += 1;
    found.totalMs += Math.max(0, Number(ms) || 0);
    if (afterFailure) found.switched += 1;
    roadUsage.set(road, found);
    // The numbers are kept in storage so that they can be read from the
    // outside, by a person looking at the machine the browser is on.
    browserApi.storageSet({
      lumeoRoadUsage: Object.fromEntries(
        [...roadUsage.entries()].map(([name, value]) => [
          name,
          {
            requests: value.requests,
            averageMs: value.requests ? Math.round(value.totalMs / value.requests) : 0,
            switched: value.switched,
          },
        ]),
      ),
    });
  } catch {
    // Writing the numbers down is a convenience, not a necessity.
  }
}

/**
 * The name of the road a request went down.
 */
function roadNameOf(url) {
  try {
    const wanted = new URL(String(url || ""));
    const bases = [
      { name: "main", base: String(state.gatewayBaseUrl || "").trim().replace(/\/+$/, "") },
      { name: "fallback", base: String(state.gatewayFallbackBaseUrl || "").trim().replace(/\/+$/, "") },
    ];
    for (const entry of bases) {
      if (!entry.base) continue;
      if (wanted.origin === new URL(entry.base).origin) return entry.name;
    }
    return wanted.host;
  } catch {
    return "";
  }
}

/**
 * Whether the address is not answering, rather than refusing.
 *
 * A refusal says the request was wrong, and asking the other address
 * would be refused the same way. An address that is not answering says
 * something about the road, and the other one may be a different road.
 */
function isAddressNotAnswering(status) {
  const code = Number(status);
  return code === 502 || code === 503 || code === 504;
}

/**
 * The other address, whichever it is.
 *
 * The one that was picked is not answering, so the other one is tried
 * whatever the probe said before: asking the probe again would pick
 * the same one.
 */
function theOtherAddress(url) {
  const bases = [
    String(state.gatewayBaseUrl || "").trim().replace(/\/+$/, ""),
    String(state.gatewayFallbackBaseUrl || "").trim().replace(/\/+$/, ""),
  ].filter(Boolean);
  if (bases.length < 2) return "";
  const wanted = String(url || "");
  const other = bases.find((base) => base && !wanted.startsWith(base));
  if (!other) return "";
  // The same path, on the other address.
  try {
    const wantedUrl = new URL(wanted);
    const otherUrl = new URL(other);
    otherUrl.pathname = wantedUrl.pathname;
    otherUrl.search = wantedUrl.search;
    return otherUrl.toString();
  } catch {
    return "";
  }
}

/**
 * The address of the gateway to use.
 *
 * The one that answered first is used when it is known, and the one in
 * the settings otherwise.
 */
function preferredGatewayBaseUrl() {
  if (preferredGatewayBase && Date.now() - preferredGatewayAt < GATEWAY_PREFERENCE_MS) {
    return preferredGatewayBase;
  }
  return String(state.gatewayBaseUrl || "").trim().replace(/\/+$/, "");
}

/**
 * The same path on the address that answered first.
 *
 * The caller asks for one address and gets the other one when it is the
 * quicker, so the content script does not have to know about the two.
 */
function resolveGatewayUrl(url) {
  const preferred = preferredGatewayBaseUrl();
  if (!preferred) return url;
  try {
    const wanted = new URL(url);
    const base = new URL(preferred);
    if (wanted.origin === base.origin) return url;
    const original = new URL(String(state.gatewayBaseUrl || "").trim());
    if (wanted.origin !== original.origin) return url;
    const prefix = original.pathname.replace(/\/+$/, "");
    const path = wanted.pathname.startsWith(prefix)
      ? wanted.pathname.slice(prefix.length)
      : wanted.pathname;
    const target = new URL(preferred);
    target.pathname = `${target.pathname.replace(/\/+$/, "")}${path}`;
    target.search = wanted.search;
    return target.toString();
  } catch {
    return url;
  }
}

async function gatewayFetch(message) {
  if (!isAllowedGatewayUrl(message.url)) {
    throw new Error("已拦截非网关地址。");
  }
  const controller = new AbortController();
  const requestId = message.requestId;
  if (requestId) inFlightRequests.set(requestId, controller);
  const headers = {};
  for (const [key, value] of Object.entries(message.headers || {})) {
    // Only the header the gateway needs is passed on, so a page cannot
    // smuggle anything else into the request.
    if (key.toLowerCase() === "authorization") headers.Authorization = String(value);
    if (key.toLowerCase() === "content-type") headers["Content-Type"] = String(value);
  }
  const init = { method: message.method || "GET", headers, redirect: "follow" };
  if (Array.isArray(message.multipart)) {
    // The speech recogniser takes a file, so the request is a form. The
    // parts travel over the message channel as bytes and are put back
    // together here.
    const form = new FormData();
    for (const part of message.multipart) {
      if (typeof part.text === "string") {
        form.append(part.name, part.text);
      } else {

        form.append(
          part.name,
          new Blob([new Uint8Array(part.bytes || [])], { type: part.contentType || "application/octet-stream" }),
          part.filename || "chunk.wav"
        );
      }
    }
    init.body = form;
    // The boundary belongs to the form, so the header is left to the
    // browser. It was carried over from the request, and it would name a
    // boundary that does not exist.
    delete headers["Content-Type"];
  } else if (message.body) {
    init.body = new Uint8Array(message.body);
  }
  // The two addresses of the gateway are asked at the same time once, and
  // the quicker one is used from then on.
  await probeGatewayBases();
  const url = resolveGatewayUrl(message.url);
  let response;
  const startedAt = Date.now();
  try {
    response = await fetch(url, { ...init, signal: controller.signal });
    // The address that was picked is not answering now.
    //
    // A gateway that gives up on the link in front of it is not the
    // gateway's fault: the request never reached it. Waiting and asking
    // again would be asking the same wall again, so the other address is
    // tried instead — it is another road, not the same one later.
    if (!response.ok && isAddressNotAnswering(response.status)) {
      // The other address, whatever the probe said: the one that was
      // picked is not answering now, and asking the probe again would
      // pick it again.
      const other = theOtherAddress(url);
      if (other) {
        response = await fetch(other, { ...init, signal: controller.signal });
        noteWhichRoadWasUsed(other, Date.now() - startedAt, true);
      }
    } else {
      noteWhichRoadWasUsed(url, Date.now() - startedAt, false);
    }
  } finally {
    if (requestId) inFlightRequests.delete(requestId);
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  // The body is handed back as a plain array: a structured clone of typed
  // arrays survives the message channel, but a plain array is easier to
  // read on the other side and does not depend on the platform.
  return {
    ok: response.ok,
    status: response.status,
    contentType: response.headers.get("Content-Type") || "",
    body: Array.from(buffer),
  };
}

async function fetchText(url) {
  if (!isAllowedCaptionFetchUrl(url)) {
    throw new Error("已拦截非 YouTube 的字幕地址。");
  }
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!isAllowedCaptionFetchUrl(response.url)) {
    throw new Error("已拦截字幕重定向。");
  }
  const text = await response.text();
  if (text.length > 2_000_000) {
    throw new Error("字幕响应过大。");
  }
  return text;
}

function isExtensionPageSender(sender) {
  const url = String(sender?.url || "");
  try {
    return !!url && url.startsWith(chrome.runtime.getURL(""));
  } catch {
    return false;
  }
}

function isYouTubeUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" &&
      (parsed.hostname === "youtube.com" || parsed.hostname.endsWith(".youtube.com"));
  } catch {
    return false;
  }
}

async function activeYouTubeTab() {
  const [currentTab] = await browserApi.queryTabs({ active: true, currentWindow: true });
  if (currentTab && isYouTubeUrl(currentTab.url)) return currentTab;

  try {
    const [focusedTab] = await browserApi.queryTabs({ active: true, lastFocusedWindow: true });
    if (focusedTab && isYouTubeUrl(focusedTab.url)) return focusedTab;
  } catch {}

  try {
    const ytTabs = await browserApi.queryTabs({ url: ["*://*.youtube.com/*", "*://youtube.com/*"] });
    const activeYt = ytTabs.find((t) => t.active) || ytTabs[0];
    if (activeYt) return activeYt;
  } catch {}

  // Self-hosting build: any page with a <video> element is acceptable.
  if (currentTab) return currentTab;

  try {
    const [anyTab] = await browserApi.queryTabs({ active: true, lastFocusedWindow: true });
    if (anyTab) return anyTab;
  } catch {}

  throw new Error("没有活动标签页。");
}

// Injected into tabs that were open before the extension loaded. Read from
// the manifest so the list and its order exist in one place only.
// The isolated-world content scripts, in the order the manifest lists them.
// The entry is found by the content script itself rather than by being the
// first one: the manifest also lists page-world helpers, and those must not
// be injected into the isolated world.
const CONTENT_SCRIPT_FILES = (chrome.runtime.getManifest()?.content_scripts || [])
  .filter((entry) => entry.world !== "MAIN")
  .find((entry) => entry.js?.includes("content.js"))?.js || [];
const EXPECTED_CONTENT_VERSION = chrome.runtime.getManifest()?.version || "2.0.0";
const CAPTION_CACHE_KEY = "lumeoCaptionCacheV1";
const SESSION_TAB_KEY = "lumeoSessionTab";

async function saveSessionTab(tabId) {
  try {
    const storage = browserApi.native?.storage?.session;
    if (tabId === null) await storage?.remove(SESSION_TAB_KEY);
    else await storage?.set({ [SESSION_TAB_KEY]: tabId });
  } catch {
    // The live tab still works if session storage is unavailable.
  }
}

async function restoreSession() {
  try {
    const stored = await browserApi.native.storage.session.get(SESSION_TAB_KEY);
    const tabId = stored[SESSION_TAB_KEY];
    if (!Number.isInteger(tabId)) return;
    try {
      const reply = await browserApi.sendTabMessage(tabId, { type: "CONTENT_SESSION_STATE" });
      if (reply?.running === true) {
        state.tabId = tabId;
        state.running = true;
        state.paused = reply.paused === true;
        state.status = typeof reply.status === "string" ? reply.status : "Translating";
        return;
      }
    } catch {
      // The tab may have closed or navigated while the background was asleep.
    }
    await saveSessionTab(null);
  } catch {
    // No session storage; start idle.
  }
}

let sessionRestore = null;
let startAttempt = null;

async function readCaptionCache() {
  const stored = await browserApi.storageGet(CAPTION_CACHE_KEY);
  return stored[CAPTION_CACHE_KEY] || { entries: {} };
}

async function writeCaptionCache(cache) {
  await browserApi.storageSet({ [CAPTION_CACHE_KEY]: cache || { entries: {} } });
}

// Inject the page-world sniffer through the scripting API. A page
// <script src="chrome-extension://..."> is blocked by YouTube's CSP with
// "Unsafe attempt to load URL ... Domains, protocols and ports must match",
// and the manifest MAIN-world content script does not run on tabs that were
// already open before the extension loaded.
async function ensureSniffer(tabId) {
  if (!tabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      files: ["services/sniffer.js"],
    });
  } catch {
    // Firefox < 128 has no MAIN-world scripting support; the manifest
    // document_start injection remains the primary path there.
  }
  await ensureBilibiliState(tabId);
}

// The ids of the Bilibili video a page is showing live on the page's own
// global, which the content script cannot see: it runs in the extension's
// isolated world. So a small helper is injected into the page's world and
// copies the ids where the content script can reach them.
async function ensureBilibiliState(tabId) {
  if (!tabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      files: ["services/bilibili-state.js"],
    });
  } catch {
    // Without MAIN-world scripting the ids have to be found another way.
  }
}

// Ensure content script and its support modules are alive in the target tab.
// PING first; if the old content script is present but the new Caption modules
// are missing (common after extension reload on an already-open YouTube tab),
// inject support files again before starting.
async function ensureContentScript(tabId) {
  let shouldReset = false;
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: "CONTENT_PING" });
    if (reply?.ok &&
      reply.version === EXPECTED_CONTENT_VERSION &&
      reply.browserApi &&
      reply.platformAdapters &&
      reply.captionPipeline &&
      reply.realtimePipeline &&
      reply.standardPipeline &&
      reply.translateService &&
      reply.captionService &&
      reply.kymaService &&
      reply.srtService &&
      reply.ttsService &&
      reply.sonioxService &&
      reply.audioUtils &&
      reply.tokenGuard &&
      reply.groqService &&
      reply.openaiTts &&
      reply.overlayModule &&
      reply.subtitleOverlayModule &&
      reply.captionFallbackChoice &&
      reply.captionOrchestrator &&
      reply.sessionManager) {
      return;
    }
    shouldReset = !!reply?.ok;
  } catch {
    // Not yet injected.
  }
  if (shouldReset) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          delete window.__lumeoContentVersion;
          delete globalThis.LumeoBrowserApi;
          for (const key of [
            "LumeoTokenGuard",
            "LumeoAudioUtils",
            "LumeoOverlay",
            "LumeoSubtitleOverlay",
            "LumeoVoicePicker",
            "LumeoCaptionFallbackChoice",
            "LumeoProviders",
            "LumeoTranslate",
            "LumeoSrtExport",
            "LumeoTTS",
            "LumeoOpenAITTS",
            "LumeoSonioxSTT",
            "LumeoGroqSTT",
            "LumeoCaptions",
            "LumeoKyma",
            "LumeoCaptionPipeline",
            "LumeoCaptionOrchestrator",
            "LumeoRealtimePipeline",
            "LumeoStandardPipeline",
          ]) {
            try { delete window[key]; } catch { }
          }
          document.querySelectorAll(".ec-root").forEach((el) => el.remove());
        },
      });
    } catch {
      // If reset fails, the following injection still covers fresh tabs.
    }
  }
  await ensureSniffer(tabId);
  await chrome.scripting.executeScript({
    target: { tabId },
    files: CONTENT_SCRIPT_FILES,
  });
  // Inserting CSS via scripting API too, since content_scripts manifest entry
  // does not run on the just-injected page if the tab pre-existed extension.
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content.css"],
    });
  } catch {
    // CSS may already be present from manifest static match — harmless.
  }
}

async function loadSettings() {
  const stored = await browserApi.storageGet(DEFAULT_SETTINGS);
  Object.assign(state, DEFAULT_SETTINGS, pickSettings(stored));
}

function pickSettings(partial) {
  return Object.fromEntries(Object.entries(partial).filter(
    ([key, value]) => Object.hasOwn(DEFAULT_SETTINGS, key) && value !== undefined,
  ));
}

async function persistSettings(partial) {
  const persistable = pickSettings(partial);
  if (Object.keys(persistable).length) {
    Object.assign(state, persistable);
    await browserApi.storageSet(persistable);
  }
}

async function handleStart(settings, explicitTab = null) {
  if (state.running || state.connecting || startAttempt) {
    return { ok: true, alreadyRunning: true, state: snapshot() };
  }
  const attempt = {};
  startAttempt = attempt;
  try {
    return await startForTab(settings, explicitTab, attempt);
  } finally {
    if (startAttempt === attempt) startAttempt = null;
  }
}

async function startForTab(settings, explicitTab, attempt) {
  const cancelled = { ok: false, error: "启动已取消。" };
  await loadSettings();
  if (startAttempt !== attempt) return cancelled;
  await persistSettings(settings || {});
  let tab = explicitTab;
  if (!tab) {
    try {
      tab = await activeYouTubeTab();
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  if (startAttempt !== attempt) return cancelled;
  state.tabId = tab.id;
  state.connecting = true;
  state.errorMessage = "";
  state.errorCode = "";
  state.missingProviders = [];
  state.slotsMissingKeys = [];
  state.status = "Connecting";

  try {
    await ensureContentScript(tab.id);
    if (startAttempt !== attempt) return cancelled;
    const reply = await browserApi.sendTabMessage(tab.id, {
      type: "CONTENT_START",
      settings: pruneSettingsForContent(snapshot()),
    });
    if (startAttempt !== attempt) return cancelled;
    if (!reply?.ok) {
      state.connecting = false;
      state.running = false;
      state.tabId = null;
      closeSonioxForTab(tab.id);
      state.errorMessage = reply?.error || "无法开始翻译。";
      state.errorCode = reply?.errorCode || "";
      state.missingProviders = reply?.missingProviders || [];
      state.slotsMissingKeys = reply?.slotsMissingKeys || [];
      state.status = state.errorMessage;
      return {
        ok: false,
        error: state.errorMessage,
        errorCode: state.errorCode,
        missingProviders: state.missingProviders,
        slotsMissingKeys: state.slotsMissingKeys,
        state: snapshot(),
      };
    }
    state.connecting = false;
    state.running = true;
    state.status = "Translating";
    await saveSessionTab(tab.id);
    if (startAttempt !== attempt) return cancelled;
    return { ok: true, state: snapshot() };
  } catch (err) {
    if (startAttempt !== attempt) return cancelled;
    state.connecting = false;
    state.running = false;
    state.tabId = null;
    closeSonioxForTab(tab.id);
    state.errorMessage = err.message || String(err);
    state.errorCode = err.errorCode || err.code || "";
    state.missingProviders = err.missingProviders || [];
    state.slotsMissingKeys = err.slotsMissingKeys || [];
    state.status = state.errorMessage;
    return { ok: false, error: state.errorMessage };
  }
}

async function handleStop() {
  const tabId = state.tabId;
  startAttempt = null;
  state.tabId = null;
  closeSonioxForTab(tabId);
  state.running = false;
  state.connecting = false;
  state.paused = false;
  state.errorMessage = "";
  state.errorCode = "";
  state.missingProviders = [];
  state.slotsMissingKeys = [];
  state.status = "Stopped";
  const clearSessionTab = saveSessionTab(null);
  if (tabId) {
    try {
      await browserApi.sendTabMessage(tabId, { type: "CONTENT_STOP" });
    } catch {
      // Tab may be gone; that's fine.
    }
  }
  await clearSessionTab;
  return { ok: true, state: snapshot() };
}

async function handleUpdateSettings(settings) {
  await persistSettings(settings || {});
  if (!state.running && !state.connecting) {
    state.errorMessage = "";
    state.errorCode = "";
    state.missingProviders = [];
    state.slotsMissingKeys = [];
    state.status = "Ready";
  }
  if (state.tabId && (state.running || state.connecting)) {
    try {
      await relayToContent(state.tabId, {
        type: "CONTENT_UPDATE_SETTINGS",
        settings: pruneSettingsForContent(snapshot()),
      });
    } catch (err) {
      state.errorMessage = err.message || String(err);
    }
  }
  return { ok: true, state: snapshot() };
}

async function handleUpdateVolume(originalVolume, voiceVolume) {
  if (typeof originalVolume === "number" && Number.isFinite(originalVolume)) {
    state.originalVolume = Math.max(0, Math.min(100, Math.round(originalVolume)));
  }
  if (typeof voiceVolume === "number" && Number.isFinite(voiceVolume)) {
    state.voiceVolume = Math.max(0, Math.min(100, Math.round(voiceVolume)));
  }
  // Persist debounced — slider drag fires many times.
  browserApi
    .storageSet({ originalVolume: state.originalVolume, voiceVolume: state.voiceVolume })
    .catch(() => { });
  if (state.tabId) {
    try {
      await relayToContent(state.tabId, {
        type: "CONTENT_UPDATE_VOLUME",
        originalVolume: state.originalVolume,
        voiceVolume: state.voiceVolume,
      });
    } catch {
      // Tab gone; volume will be re-applied next start.
    }
  }
  return { ok: true };
}

// Content-side push: session live state + transient events.
function handleContentEvent(message, senderTabId) {
  if (senderTabId && state.tabId && senderTabId !== state.tabId) {
    return; // Ignore events from other inactive YouTube tabs
  }
  if (message.type === "UPDATE_SETTINGS" && message.settings && typeof message.settings === "object") {
    const filtered = filterContentSettings(message.settings);
    if (Object.keys(filtered).length) {
      void persistSettings(filtered);
    }
  }
  if (message.type === "CONTENT_STATE") {
    if (senderTabId !== state.tabId) return;
    if (typeof message.running === "boolean") state.running = message.running;
    if (typeof message.paused === "boolean") state.paused = message.paused;
    if (typeof message.status === "string") state.status = message.status;
    if (typeof message.errorMessage === "string") state.errorMessage = message.errorMessage;
    if (typeof message.errorCode === "string") state.errorCode = message.errorCode;
    if (Array.isArray(message.missingProviders)) state.missingProviders = message.missingProviders;
    if (Array.isArray(message.slotsMissingKeys)) state.slotsMissingKeys = message.slotsMissingKeys;
  }
  if (message.type === "CONTENT_ENDED") {
    if (senderTabId !== state.tabId) return;
    startAttempt = null;
    closeSonioxForTab(senderTabId);
    state.running = false;
    state.connecting = false;
    state.paused = false;
    state.tabId = null;
    void saveSessionTab(null);
    state.status = message.reason || "Stopped";
  }
}

function startSonioxWebSocket(apiKey, langHints) {
  closeSonioxWebSocket();

  const currentWs = new WebSocket("wss://stt-rt.soniox.com/transcribe-websocket");
  sonioxWs = currentWs;

  currentWs.onopen = () => {
    if (sonioxWs !== currentWs) return;
    currentWs.send(JSON.stringify({
      api_key: apiKey,
      model: "stt-rt-v4",
      audio_format: "pcm_s16le",
      sample_rate: 16000,
      num_channels: 1,
      language_hints: langHints || [],
      enable_endpoint_detection: true,
      enable_language_identification: true,
    }));
    forwardToSonioxTab({ action: "sonioxStatus", status: "connected" });
  };

  currentWs.onmessage = (event) => {
    if (sonioxWs !== currentWs) return;
    try {
      const data = JSON.parse(event.data);
      if (data.error_code) {
        forwardToSonioxTab({
          action: "sonioxError",
          error: `${data.error_code}: ${data.error_message}`,
        });
        if (sonioxWs === currentWs) closeSonioxWebSocket();
        return;
      }
      forwardToSonioxTab({ action: "sonioxResult", data });
    } catch {
      // Ignore malformed upstream frames; the next valid frame recovers.
    }
  };

  currentWs.onerror = () => {
    if (sonioxWs !== currentWs) return;
    forwardToSonioxTab({ action: "sonioxError", error: "WebSocket 连接失败" });
  };

  currentWs.onclose = () => {
    if (sonioxWs === currentWs) {
      forwardToSonioxTab({ action: "sonioxResult", data: { tokens: [], finished: true } });
      sonioxWs = null;
    }
  };
}

function closeSonioxWebSocket() {
  if (!sonioxWs) return;
  const ws = sonioxWs;
  sonioxWs = null;
  try {
    if (ws.readyState === WebSocket.OPEN) ws.send("");
  } catch { }
  try { ws.close(); } catch { }
}

function closeSonioxForTab(tabId) {
  if (sonioxTabId === null || tabId !== sonioxTabId) return;
  closeSonioxWebSocket();
  sonioxTabId = null;
}

function forwardToSonioxTab(msg) {
  if (sonioxTabId) browserApi.sendTabMessage(sonioxTabId, msg).catch(() => { });
}

function handleLegacyCaptionMessage(message, sender, sendResponse) {
  switch (message?.action) {
    case "fetchUrl":
      if (!isTrustedPageSender(sender) || !isAllowedCaptionFetchUrl(message.url)) {
        sendResponse({ ok: false, error: "已拦截字幕地址。" });
        return false;
      }
      fetchText(message.url)
        .then((text) => sendResponse({ ok: true, text }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    case "gatewayFetchAbort": {
      const controller = inFlightRequests.get(message.requestId);
      if (controller) {
        try { controller.abort(); } catch {}
        inFlightRequests.delete(message.requestId);
      }
      return { ok: true };
    }
    case "gatewayFetch":
      // Only the tab that owns the live session may use the proxy. Any page
      // on the internet may talk to the background, so without this check a
      // page could borrow the extension to reach the gateway.
      if (!isTrustedPageSender(sender) || !ownsSession(sender)) {
            sendResponse({ ok: false, error: "该标签页没有正在运行的 Lumeo 会话。" });
        return false;
      }
      gatewayFetch(message)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => {
            sendResponse({ ok: false, error: err.message || String(err) });
        });
      return true;
    case "startSonioxWs":
      // The background owns the stored Soniox key. A content script must not
      // be able to open a keyed provider socket with a caller-supplied key,
      // and only the tab that owns the live session may start one.
      if (!isTrustedPageSender(sender) || !state.tabId || sender.tab?.id !== state.tabId
        || !(state.running || state.connecting)) {
        sendResponse({ ok: false, error: "该标签页没有正在运行的 Lumeo 会话。" });
        return false;
      }
      (async () => {
        const tabId = sender.tab.id;
        await loadSettings();
        if (state.tabId !== tabId || !(state.running || state.connecting)) {
          sendResponse({ ok: false, error: "该标签页没有正在运行的 Lumeo 会话。" });
          return;
        }
        if (!state.sonioxApiKey) {
          sendResponse({ ok: false, error: "缺少 Soniox API 密钥。" });
          return;
        }
        sonioxTabId = tabId;
        startSonioxWebSocket(state.sonioxApiKey, message.langHints);
        sendResponse({ ok: true });
      })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    case "sonioxAudio":
      if (!isTrustedPageSender(sender) || !state.tabId || sender.tab?.id !== state.tabId) return false;
      if (sonioxWs?.readyState === WebSocket.OPEN) {
        sonioxWs.send(new Int16Array(message.samples).buffer);
      }
      return false;
    case "stopSonioxWs":
      if (!isTrustedPageSender(sender) || sender.tab?.id !== sonioxTabId) {
        sendResponse({ ok: false, error: "该标签页没有活动的 Soniox 连接。" });
        return false;
      }
      closeSonioxForTab(sender.tab.id);
      sendResponse({ ok: true });
      return false;
    case "captionCacheGet":
      // The caption cache holds raw transcript text, so only the tab that
      // owns the running session may read or write it. Other pages (even
      // other http(s) pages the extension now runs on) are rejected.
      if (!isExtensionPageSender(sender) &&
          !(isTrustedPageSender(sender) && state.tabId && sender.tab?.id === state.tabId)) {
        sendResponse({ ok: false, error: "已拦截非法来源。" });
        return false;
      }
      readCaptionCache()
        .then((cache) => sendResponse({ ok: true, cache }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    case "captionCacheSet":
      if (!isExtensionPageSender(sender) &&
          !(isTrustedPageSender(sender) && state.tabId && sender.tab?.id === state.tabId)) {
        sendResponse({ ok: false, error: "已拦截非法来源。" });
        return false;
      }
      writeCaptionCache(message.cache)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    case "captionCacheClear":
      if (!isExtensionPageSender(sender) &&
          !(isTrustedPageSender(sender) && state.tabId && sender.tab?.id === state.tabId)) {
        sendResponse({ ok: false, error: "已拦截非法来源。" });
        return false;
      }
      writeCaptionCache({ entries: {}, stats: { bytes: 0, count: 0, clearedAt: Date.now() } })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    default:
      return null;
  }
}

const aiExplanationCache = new Map();
const MAX_AI_CACHE_SIZE = 250;

async function handleExplainWordContext(message) {
  await loadSettings();

  const word = String(message?.word || "").trim().slice(0, 120);
  const sentence = String(message?.sentence || "").trim().slice(0, 600);
  const targetLanguage = String(message?.targetLanguage || state.targetLanguage || "en").slice(0, 32);

  if (!word) {
    return { ok: false, error: "没有提供单词。" };
  }

  // The provider is background-owned. A content script must not be able to
  // spend any stored AI key by naming a different provider in the message.
  const provider = state.translateProvider;
  if (!["gemini", "groq", "openai", "openrouter", "custom-gateway", "google-free"].includes(provider)) {
    return { ok: false, error: "当前服务商不支持单词释义。" };
  }

  const cacheKey = `${provider}::${targetLanguage}::${word.toLowerCase()}::${sentence}`;
  if (aiExplanationCache.has(cacheKey)) {
    return { ok: true, data: aiExplanationCache.get(cacheKey) };
  }

  const options = {
    provider,
    geminiKey: state.geminiKey,
    geminiModel: state.geminiModel,
    groqApiKey: state.groqApiKey,
    groqModel: state.groqModel,
    openaiKey: state.openaiKey,
    openaiModel: state.openaiModel,
    openRouterKey: state.openRouterKey,
    openRouterModel: state.openRouterModel,
    customProxyApiKey: state.customProxyApiKey,
    customProxyBaseUrl: state.customProxyBaseUrl,
    customProxyModelId: state.customProxyModelId,
  };

  try {
    const translateApi = globalThis.LumeoTranslate;
    if (!translateApi?.explainWordInContext) {
      throw new Error("翻译服务不可用。");
    }
    const result = await translateApi.explainWordInContext(word, sentence, targetLanguage, options);
    result.provider = provider;

    if (aiExplanationCache.size >= MAX_AI_CACHE_SIZE) {
      aiExplanationCache.delete(aiExplanationCache.keys().next().value);
    }
    aiExplanationCache.set(cacheKey, result);

    return { ok: true, data: result };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

const SUMMARY_MAX_CHARS = 15000;

async function handleSummarizeTranscript(message) {
  await loadSettings();
  // Comes from a YouTube tab: keep only bounded plain text. The summarizer
  // reads 15,000 characters at most, so anything past that is dropped here.
  const cues = [];
  let budget = SUMMARY_MAX_CHARS;
  for (const cue of Array.isArray(message?.cues) ? message.cues : []) {
    if (budget <= 0) break;
    const text = String(cue?.translated || cue?.text || "").trim().slice(0, budget);
    if (!text) continue;
    cues.push({ text });
    budget -= text.length + 1;
  }
  const targetLanguage = String(message?.targetLanguage || state.targetLanguage || "en").slice(0, 32);

  let provider = state.translateProvider;
  if (provider === "google-free" || !provider) {
    if (state.geminiKey) provider = "gemini";
    else if (state.groqApiKey) provider = "groq";
    else if (state.openaiKey) provider = "openai";
    else if (state.openRouterKey) provider = "openrouter";
    else if (state.customProxyApiKey || state.customProxyBaseUrl) provider = "custom-gateway";
  }

  if (provider === "google-free" || !provider) {
    return {
      ok: false,
      needKey: true,
      error: "Please configure an AI provider (Gemini, Groq, OpenAI, or Custom Gateway) in Lumeo Settings to summarize videos.",
    };
  }

  const options = {
    provider,
    geminiKey: state.geminiKey,
    geminiModel: state.geminiModel,
    groqApiKey: state.groqApiKey,
    groqModel: state.groqModel,
    openaiKey: state.openaiKey,
    openaiModel: state.openaiModel,
    openRouterKey: state.openRouterKey,
    openRouterModel: state.openRouterModel,
    customProxyApiKey: state.customProxyApiKey,
    customProxyBaseUrl: state.customProxyBaseUrl,
    customProxyModelId: state.customProxyModelId,
  };

  const translateApi = globalThis.LumeoTranslate;
  if (!translateApi?.summarizeTranscript) {
    throw new Error("翻译服务不可用。");
  }
  const result = await translateApi.summarizeTranscript(cues, targetLanguage, options);
  return { ok: true, summary: result.summary, provider: result.provider };
}

function contentSafeResult(result, contentSender) {
  if (!contentSender || !result || typeof result !== "object" || !result.state) return result;
  // Strip every provider key/non-writable field before a state snapshot crosses
  // back into the YouTube tab.
  return {
    ...result,
    state: pruneSettingsForContent(result.state, { includeActiveKeys: false }),
  };
}

// Options page / content → background → content router.
function handleRuntimeMessage(message, sender, sendResponse) {
  const legacyHandled = handleLegacyCaptionMessage(message, sender, sendResponse);
  if (legacyHandled !== null) return legacyHandled;

  const isExtensionOrigin = isExtensionPageSender(sender);
  const contentSender = !!(sender?.tab && !isExtensionOrigin);

  if (message?.type === "ENSURE_SNIFFER") {
    if (!isTrustedPageSender(sender)) {
      sendResponse({ ok: false, error: "已拦截不可信来源。" });
      return false;
    }
    ensureSniffer(sender?.tab?.id || state.tabId)
      .then(() => sendResponse?.({ ok: true }))
      .catch((err) => sendResponse?.({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "GET_PROVIDER_KEY") {
    if (!isTrustedPageSender(sender)) {
      sendResponse({ ok: false, error: "已拦截不可信来源。" });
      return false;
    }
    const tabId = sender?.tab?.id;
    const ownsSession = () => state.tabId && tabId === state.tabId && (state.running || state.connecting);
    if (!ownsSession()) {
      sendResponse({ ok: false, error: "该标签页没有正在运行的 Lumeo 会话。" });
      return false;
    }
    const allowedKeys = new Set(["geminiKey", "openaiKey", "groqApiKey", "sonioxApiKey", "kymaKey"]);
    const keyName = String(message.key || "");
    if (!allowedKeys.has(keyName)) {
      sendResponse({ ok: false, error: "未知的服务商密钥。" });
      return false;
    }
    (async () => {
      await loadSettings();
      if (keyName === "kymaKey") {
        const session = ownsSession() && await browserApi.sendTabMessage(tabId, { type: "CONTENT_SESSION_STATE" });
        if (!ownsSession() || state.tier !== "caption" || session?.choosingCaptionFallback !== true) {
          sendResponse({ ok: false, error: "该服务商密钥当前未被使用。" });
          return;
        }
        sendResponse({ ok: true, key: state.kymaKey || "" });
        return;
      }
      const neededKeys = providerKeyFieldsForSettings(state);
      if (!neededKeys.has(keyName)) {
        sendResponse({ ok: false, error: "该服务商密钥当前未被使用。" });
        return;
      }
      sendResponse({ ok: true, key: state[keyName] || "" });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SUMMARIZE_TRANSCRIPT") {
    if (!isExtensionOrigin && !isTrustedPageSender(sender)) {
      sendResponse({ ok: false, error: "已拦截非法来源。" });
      return false;
    }
    handleSummarizeTranscript(message)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "EXPLAIN_WORD_CONTEXT") {
    if (!isExtensionOrigin && !isTrustedPageSender(sender)) {
      sendResponse({ ok: false, error: "已拦截非法来源。" });
      return false;
    }
    handleExplainWordContext(message)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "OPEN_OPTIONS_PAGE") {
    if (!isExtensionOrigin && !isTrustedPageSender(sender)) {
      sendResponse?.({ ok: false, error: "已拦截非法来源。" });
      return false;
    }
    if (typeof chrome !== "undefined" && chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else if (typeof chrome !== "undefined" && chrome.tabs?.create) {
      chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
    }
    sendResponse?.({ ok: true });
    return false;
  }

  if (message?.type === "OPEN_CHROME_ACCESSIBILITY_SETTINGS") {
    if (!isExtensionOrigin && !isTrustedPageSender(sender)) {
      sendResponse?.({ ok: false, error: "已拦截非法来源。" });
      return false;
    }
    if (!browserApi.supportsChromeLiveCaption()) {
      sendResponse({ ok: false, error: "当前浏览器不支持 Chrome 实时字幕。" });
      return false;
    }
    chrome.tabs.create({ url: "chrome://settings/accessibility" })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, error: "无法打开 Chrome 无障碍设置。" }));
    return true;
  }

  // Content-originated messages (have sender.tab from non-extension origin).
  if (contentSender) {
    if (!isTrustedPageSender(sender)) {
      sendResponse({ ok: false, error: "已拦截不可信来源。" });
      return false;
    }
    if (!["START", "STOP", "GET_STATE", "UPDATE_SETTINGS", "UPDATE_VOLUME"].includes(message?.type)) {
      handleContentEvent(message, sender.tab.id);
      sendResponse?.({ ok: true });
      return false;
    }
    // Only the tab that owns the live session may mutate or stop it. A second
    // YouTube tab must not cancel another tab's translation.
    if (["STOP", "UPDATE_SETTINGS", "UPDATE_VOLUME"].includes(message?.type)
      && state.tabId
      && sender.tab.id !== state.tabId) {
      sendResponse({ ok: true, ignored: true });
      return false;
    }
  }

  // Session commands & router.
  (async () => {
    try {
      switch (message?.type) {
        case "GET_STATE": {
          await loadSettings();
          if (!state.running && !state.connecting) {
            state.errorMessage = "";
            state.errorCode = "";
            state.missingProviders = [];
            state.slotsMissingKeys = [];
            state.status = "Ready";
          }
          // Content scripts live on the untrusted YouTube tab. They read only
          // non-secret preferences; active provider keys travel through
          // CONTENT_START and the on-demand GET_PROVIDER_KEY path.
          sendResponse({
            ok: true,
            state: contentSender
              ? pruneSettingsForContent(snapshot(), { includeActiveKeys: false })
              : snapshot(),
          });
          break;
        }
        case "START": {
          const settings = contentSender ? filterContentSettings(message.settings) : message.settings;
          sendResponse(contentSafeResult(
            await handleStart(settings, sender?.tab || null),
            contentSender,
          ));
          break;
        }
        case "STOP":
          sendResponse(contentSafeResult(await handleStop(), contentSender));
          break;
        case "UPDATE_SETTINGS": {
          const settings = contentSender ? filterContentSettings(message.settings) : message.settings;
          sendResponse(contentSafeResult(await handleUpdateSettings(settings), contentSender));
          break;
        }
        case "UPDATE_VOLUME":
          sendResponse(await handleUpdateVolume(
            message.originalVolume,
            message.voiceVolume,
          ));
          break;
        default:
          sendResponse({ ok: false, error: "未知消息：" + message?.type });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;  // async sendResponse
}

/**
 * What this copy of the extension can do.
 *
 * Chrome keeps serving the files it read when the extension was loaded,
 * so the browser may be running a copy that is older than the one on the
 * disk. When a change seems to have no effect, this says whether the
 * running copy has the thing that was changed.
 *
 * The service worker of an extension is stopped and started again when
 * it has been idle, so the time it was started says nothing about which
 * copy is running. What it has in it does.
 */
function reportWhatThisCopyCanDo() {
  try {
    chrome.storage.local.set({
      lumeoWhatThisCopyCanDo: {
        // The two addresses of the gateway are both asked, and the
        // quicker one is used.
        twoGatewayAddresses: typeof probeGatewayBases === "function"
          && typeof preferredGatewayBaseUrl === "function"
          && typeof resolveGatewayUrl === "function",
        // The settings the background keeps include the second address.
        keepsSecondAddress: Object.hasOwn(DEFAULT_SETTINGS, "gatewayFallbackBaseUrl"),
        // How long the quicker address is remembered.
        remembersForMinutes: Math.round(GATEWAY_PREFERENCE_MS / 60000),
        at: Date.now(),
      },
    });
  } catch {}
}

chrome.runtime.onInstalled?.addListener(() => reportWhatThisCopyCanDo());
chrome.runtime.onStartup?.addListener(() => reportWhatThisCopyCanDo());
reportWhatThisCopyCanDo();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sessionRestore) return handleRuntimeMessage(message, sender, sendResponse);
  void sessionRestore.then(() => handleRuntimeMessage(message, sender, sendResponse));
  return true;
});

function handleTabRemoved(tabId) {
  if (tabId === state.tabId) {
    void handleStop();
  }
}

function handleTabUpdated(tabId, changeInfo) {
  if (tabId !== state.tabId) return;
  // Stop ONLY when URL actually changes (ignore audible, title, favicon, status)
  if (changeInfo.url) {
    void handleStop();
  }
}

// Register wake-up listeners synchronously, then wait for the owner if needed.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (sessionRestore) void sessionRestore.then(() => handleTabRemoved(tabId));
  else handleTabRemoved(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (sessionRestore) void sessionRestore.then(() => handleTabUpdated(tabId, changeInfo));
  else handleTabUpdated(tabId, changeInfo);
});

chrome.action?.onClicked?.addListener(async (tab) => {
  let youtubeVideoTab = false;
  try {
    const parsed = new URL(tab?.url || "");
    const hostOk = parsed.protocol === "https:" &&
      (parsed.hostname === "youtube.com" || parsed.hostname.endsWith(".youtube.com"));
    youtubeVideoTab = hostOk && /^\/(watch|shorts|live)(\/|$)/.test(parsed.pathname);
  } catch {
    youtubeVideoTab = false;
  }
  if (tab?.id && youtubeVideoTab) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_OVERLAY" });
      return;
    } catch {}
    // The tab was open before the extension was installed or updated, so it
    // has no content script yet. Inject it instead of opening Settings.
    try {
      await ensureContentScript(tab.id);
      await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_OVERLAY" });
      return;
    } catch {}
  }
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else if (chrome.tabs?.create) {
    chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
  }
});

if (browserApi.native?.storage?.session) {
  sessionRestore = restoreSession().finally(() => { sessionRestore = null; });
}
void loadSettings();
void browserApi.native?.storage?.local?.remove?.(Object.keys(DEFAULT_SESSION_STATE)).catch(() => {});

if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") {
      for (const [key, change] of Object.entries(changes)) {
        if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
        state[key] = change.newValue === undefined ? DEFAULT_SETTINGS[key] : change.newValue;
      }
    }
  });
}
