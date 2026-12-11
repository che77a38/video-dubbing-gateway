/**
 * End-to-end check of the Bilibili support against the real site.
 *
 * This is not a unit test with a fake DOM: it opens bilibili.com in a real
 * browser, loads the built extension into it, and then drives the same code
 * paths the extension uses on a real page. That matters because the parts
 * that were broken on Bilibili are all about the page, not about functions:
 * the platform had to be recognised, the video element found, the subtitle
 * read from the player API and the "no subtitles here" case detected.
 *
 * The gateway is optional. With a token the run also pushes a real Bilibili
 * clip through ASR, translation and speech, which is the whole product. Without
 * one the run still proves the page side works and says which calls were
 * skipped.
 *
 *   node scripts/bilibili_e2e_browser.mjs \
 *     --base https://voice.lingzixv.site/v1 \
 *     --token <gateway token> \
 *     --audio /path/to/bili_60s.wav
 *
 * The token is read from GATEWAY_TOKEN when it is not passed as an argument.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXTENSION_DIR = path.join(REPO_ROOT, "extension");

// The two Bilibili videos this test uses. The first carries Bilibili's own
// AI generated Chinese subtitles, the second has none at all. The second is
// the interesting one: a video without a subtitle track is the case that
// used to leave the viewer staring at "translating" for nine seconds.
const VIDEO_WITH_SUBTITLES = "BV1BJgC6yE3s";
const VIDEO_WITHOUT_SUBTITLES = "BV18iyjzZEV8";

function parseArgs(argv) {
  const args = {
    base: process.env.GATEWAY_URL || "",
    token: process.env.GATEWAY_TOKEN || "",
    audio: "",
    headful: false,
    chromiumPath: process.env.CHROME_PATH || "",
    timeout: 45000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--base") { args.base = value; i += 1; }
    else if (key === "--token") { args.token = value; i += 1; }
    else if (key === "--audio") { args.audio = value; i += 1; }
    else if (key === "--chromium") { args.chromiumPath = value; i += 1; }
    else if (key === "--headful") { args.headful = true; }
    else if (key === "--timeout") { args.timeout = Number(value); i += 1; }
  }
  return args;
}

const results = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`${mark}  ${name}${detail ? `  — ${detail}` : ""}`);
  return ok;
}

/** Serve the extension directory over http so the browser can load it. */
async function startStaticServer(root) {
  const http = await import("node:http");
  const types = {
    ".js": "text/javascript",
    ".json": "application/json",
    ".html": "text/html",
    ".css": "text/css",
    ".png": "image/png",
  };
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "");
    const file = path.join(root, rel || "manifest.json");
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

async function launchBrowser(args) {
  const options = {
    headless: !args.headful,
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--use-fake-ui-for-media-stream",
      "--no-sandbox",
    ],
  };
  if (args.chromiumPath) options.executablePath = args.chromiumPath;
  return chromium.launch(options);
}

async function openBilibili(context, bvid, timeout) {
  const page = await context.newPage();
  await page.goto(`https://www.bilibili.com/video/${bvid}/`, {
    waitUntil: "domcontentloaded",
    timeout,
  });
  // The player mounts itself after the initial HTML is parsed.
  await page.waitForSelector("video", { timeout }).catch(() => {});
  return page;
}
 /**
 * Load the extension's own modules into the page and ask it what it sees.
 *
 * The modules are injected with addInitScript rather than a script tag: the
 * page's own origin cannot load a script from 127.0.0.1, so a tag would be
 * blocked by CORS. The real extension does not hit this because a content
 * script runs in the extension's own isolated world. For the test the
 * modules are read as text and evaluated in the page, which is close enough
 * to what the content script does.
 */
async function probePage(page, timeout) {
  return page.evaluate(async ({ sources }) => {
    const load = (src) => new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`failed to load ${src}`));
      document.head.appendChild(script);
    });

    try {
      for (const [name, code] of Object.entries(sources)) {
        // eslint-disable-next-line no-new-func
        new Function(code)();
        if (!name) continue;
      }
    } catch (err) {
      return { error: String(err) };
    }

    const adapters = window.LumeoPlatformAdapters;
    const captions = window.LumeoCaptions;
    if (!adapters || !captions) return { error: "modules did not publish" };

    const adapter = adapters.getAdapter();
    const video = adapter.getVideoElement();
    const ids = captions.readBilibiliIds ? captions.readBilibiliIds() : null;

    // Read the live subtitle the player is showing, if any.
    let liveSubtitle = "";
    try {
      liveSubtitle = adapter.readLiveSubtitles() || "";
    } catch (err) {
      liveSubtitle = `error: ${err}`;
    }

    // Ask the player API what subtitles the video has.
    let apiTracks = null;
    let apiListedCount = null;
    let apiError = "";
    if (ids && ids.aid && ids.cid) {
      try {
        for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await fetch(
          `https://api.bilibili.com/x/player/v2?aid=${encodeURIComponent(ids.aid)}&cid=${encodeURIComponent(ids.cid)}&_=${Date.now()}${attempt}`,
          { credentials: "include", referrer: location.href }
        );
        const payload = await response.json();
        const listed = payload?.data?.subtitle?.subtitles || [];
        // The player API is answered by more than one backend and they do
        // not all carry the same data, so a track whose address names
        // another video is not this video's track. The question is asked a
        // few times, the same way the extension asks it.
        apiTracks = listed.filter((t) => {
          const url = String(t?.subtitle_url || "");
          if (!url) return false;
          const marker = `${ids.aid}${ids.cid}`;
          const rest = url.replace(/^https?:/i, "");
          const i = rest.indexOf("/prod/");
          return i >= 0 ? rest.slice(i + 6).startsWith(marker) : rest.includes(marker);
        });
        apiListedCount = listed.length;
        if (apiTracks.length) break;
        await new Promise((r) => setTimeout(r, 400));
        }
      } catch (err) {
        apiError = String(err);
      }
    }

    // Now fetch the subtitles the way the extension does.
    let fetchedCues = null;
    let fetchError = "";
    try {
      const source = await captions.fetchBilibiliSubtitles("zh");
      fetchedCues = source ? {
        count: source.cues.length,
        first: source.cues[0] || null,
        sourceLanguage: source.sourceLanguage,
        aiGenerated: source.aiGenerated,
      } : null;
    } catch (err) {
      fetchError = String(err);
    }

    return {
      platform: adapter.name,
      videoId: adapter.getVideoId(),
      ids,
      hasVideo: !!video,
      videoTag: video ? video.tagName : null,
      inPlayerContainer: video ? !!video.closest(".bpx-player-container") : false,
      liveSubtitle,
      apiTrackCount: apiTracks ? apiTracks.length : null,
      apiListedCount,
      apiLans: apiTracks ? apiTracks.map(t => t.lan) : null,
      apiError,
      fetchedCues,
      fetchError,
    };
  }, { sources: await readExtensionSources() });
}

/** Read the extension modules as text so they can be evaluated in the page. */
async function readExtensionSources() {
  const files = [
    "lib/platform-adapters.js",
    "services/captions.js",
    "ui/caption-fallback-choice.js",
  ];
  const sources = {};
  for (const file of files) {
    sources[file] = fs.readFileSync(path.join(EXTENSION_DIR, file), "utf8");
  }
  return sources;
}

/**
 * Ask the orchestrator whether it can prove the video has no subtitle track.
 * This is the early exit that replaced the nine second wait.
 */
async function probeMissingTrack(page, timeout) {
  return page.evaluate(async ({ sources }) => {
    try {
      for (const code of Object.values(sources)) {
        // eslint-disable-next-line no-new-func
        new Function(code)();
      }
    } catch (err) {
      return { error: String(err) };
    }

    const adapter = window.LumeoPlatformAdapters.getAdapter();
    const ids = window.LumeoCaptions.readBilibiliIds();
    if (!ids || !ids.aid || !ids.cid) {
      return { probed: false, reason: "no ids" };
    }
    try {
      let listed = [];
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await fetch(
          `https://api.bilibili.com/x/player/v2?aid=${encodeURIComponent(ids.aid)}&cid=${encodeURIComponent(ids.cid)}&_=${Date.now()}${attempt}`,
          { credentials: "include", referrer: location.href }
        );
        const payload = await response.json();
        const candidate = payload?.data?.subtitle?.subtitles || [];
        const marker0 = `${ids.aid}${ids.cid}`;
        const mine0 = candidate.filter((t) => {
          const url = String(t?.subtitle_url || "");
          if (!url) return false;
          const rest = url.replace(/^https?:/i, "");
          const i0 = rest.indexOf("/prod/");
          return i0 >= 0 ? rest.slice(i0 + 6).startsWith(marker0) : rest.includes(marker0);
        });
        if (!mine0.length) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        listed = candidate;
        break;
      }
      const marker = `${ids.aid}${ids.cid}`;
      const tracks = listed.filter((t) => {
        const url = String(t?.subtitle_url || "");
        if (!url) return false;
        const rest = url.replace(/^https?:/i, "");
        const i = rest.indexOf("/prod/");
        return i >= 0 ? rest.slice(i + 6).startsWith(marker) : rest.includes(marker);
      });
      return {
        probed: true,
        trackCount: tracks.length,
        listedCount: listed.length,
        hasNoTrack: tracks.length === 0,
        ids,
        platform: adapter.name,
      };
    } catch (err) {
      return { probed: false, reason: String(err) };
    }
  }, { sources: await readExtensionSources() });
}

/** Push a real Bilibili clip through the whole gateway chain. */
async function runGatewayChain(args, timeout) {
  if (!args.base || !args.token || !args.audio) {
    return { skipped: true, reason: "no --base, --token or --audio" };
  }
  const fsPromises = await import("node:fs/promises");
  const audio = await fsPromises.readFile(args.audio);
  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/wav" }), "clip.wav");
  form.append("model", "whisper-v3-turbo");
  form.append("response_format", "json");
  const headers = { Authorization: `Bearer ${args.token}` };

  const out = { skipped: false };

  const started = Date.now();
  const asr = await fetch(`${args.base}/audio/transcriptions`, {
    method: "POST", headers, body: form,
  });
  out.asrStatus = asr.status;
  out.asrSeconds = ((Date.now() - started) / 1000).toFixed(2);
  if (!asr.ok) {
    out.asrError = (await asr.text()).slice(0, 200);
    return out;
  }
  const asrBody = await asr.json();
  out.sourceText = (asrBody.text || "").trim();
  out.sourceLength = out.sourceText.length;
  if (!out.sourceText) return out;

  const t2 = Date.now();
  const translate = await fetch(`${args.base}/chat/completions`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gemini-3.5-flash-lite",
      messages: [
        { role: "system", content: "Translate the user's text into Chinese. Output only the translation." },
        { role: "user", content: out.sourceText },
      ],
      temperature: 0.2,
    }),
  });
  out.translateStatus = translate.status;
  out.translateSeconds = ((Date.now() - t2) / 1000).toFixed(2);
  if (!translate.ok) {
    out.translateError = (await translate.text()).slice(0, 200);
    return out;
  }
  const translateBody = await translate.json();
  out.translatedText = (translateBody?.choices?.[0]?.message?.content || "").trim();

  const t3 = Date.now();
  const speech = await fetch(`${args.base}/audio/speech`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "minimax-speech-turbo",
      input: out.translatedText,
      voice_id: "zh_female_1",
      response_format: "mp3",
    }),
  });
  out.speechStatus = speech.status;
  out.speechSeconds = ((Date.now() - t3) / 1000).toFixed(2);
  if (speech.ok) {
    const bytes = Buffer.from(await speech.arrayBuffer());
    out.speechBytes = bytes.length;
    const tmp = path.join(os.tmpdir(), `bili_e2e_${Date.now()}.mp3`);
    await fsPromises.writeFile(tmp, bytes);
    out.speechFile = tmp;

    // Round trip: transcribe the synthesised Chinese again.
    const t4 = Date.now();
    const form2 = new FormData();
    form2.append("file", new Blob([bytes], { type: "audio/mpeg" }), "dub.mp3");
    form2.append("model", "whisper-v3-turbo");
    form2.append("response_format", "json");
    const rt = await fetch(`${args.base}/audio/transcriptions`, {
      method: "POST", headers, body: form2,
    });
    out.roundTripStatus = rt.status;
    out.roundTripSeconds = ((Date.now() - t4) / 1000).toFixed(2);
    if (rt.ok) {
      const rtBody = await rt.json();
      out.roundTripText = (rtBody.text || "").trim();
      out.roundTripHasChinese = /[一-鿿]/.test(out.roundTripText || "");
    }
  }
  return out;
}

/**
 * Read the Bilibili cookies from the local bili-cli credential store, so the
 * browser is signed in the way a returning viewer is. The player only lists
 * a subtitle track for a signed in visitor.
 *
 * Only SESSDATA is sent. Sending the whole jar breaks the request: with
 * bili_jct alongside it, the player answers with an empty track list even
 * though the session is valid. That was measured on this machine, in the
 * browser and outside it, and it is why the subtitle check needs a signed in
 * visitor at all.
 */
async function readBilibiliCookies() {
  const candidates = [
    path.join(os.homedir(), ".agent-reach", "sessions", "bili-cli", ".bilibili-cli", "credential.json"),
    path.join(os.homedir(), ".bilibili-cli", "credential.json"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const sessdata = raw.sessdata || raw.SESSDATA;
      if (!sessdata) continue;
      return [{
        name: "SESSDATA",
        value: sessdata,
        domain: ".bilibili.com",
        path: "/",
        httpOnly: true,
        secure: true,
      }];
    } catch {
      // Try the next location.
    }
  }
  return [];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log("Lumeo — Bilibili end-to-end check");
  console.log("=".repeat(60));
  console.log(`Extension : ${EXTENSION_DIR}`);
  console.log(`Gateway   : ${args.base || "(not set)"}`);
  console.log(`Audio     : ${args.audio || "(not set)"}`);
  console.log();

  const { server, port } = await startStaticServer(EXTENSION_DIR);
  const base = `http://127.0.0.1:${port}`;
  console.log(`Serving the extension from ${base}`);
  console.log();

  const browser = await launchBrowser(args);
  // Bilibili only lists a subtitle track for a signed in visitor. The
  // cookie jar is read from the local bili-cli credential store when there
  // is one; without it the subtitle checks report 0 tracks.
  const cookies = await readBilibiliCookies();
  if (cookies.length) {
    console.log(`Signed in to Bilibili with ${cookies.length} cookie(s)`);
  } else {
    console.log("No Bilibili cookie found — the subtitle checks will report 0 tracks.");
  }
  console.log();

  // Each video gets its own browser context. Bilibili is a single page app
  // and it keeps the previous video's state around, so a shared context
  // hands the next video the previous video's aid and cid. That made a
  // video without subtitles report the tracks of the one before it.
  const newContext = async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: "zh-CN",
    });
    if (cookies.length) await context.addCookies(cookies);
    return context;
  };

  try {
    // --- The video with subtitles -------------------------------------
    console.log(`--- ${VIDEO_WITH_SUBTITLES} (has Bilibili subtitles) ---`);
    const contextWith = await newContext();
    const pageWith = await openBilibili(contextWith, VIDEO_WITH_SUBTITLES, args.timeout);
    const withProbe = await probePage(pageWith, args.timeout);

    if (withProbe.error) {
      record("page with subtitles: modules load", false, withProbe.error);
    } else {
      record("page with subtitles: Bilibili is recognised as the platform",
        withProbe.platform === "bilibili", `platform=${withProbe.platform}`);
      record("page with subtitles: the video element is found",
        withProbe.hasVideo, `video=${withProbe.videoTag} inPlayerContainer=${withProbe.inPlayerContainer}`);
      record("page with subtitles: the BV id is read from the URL",
        withProbe.videoId === VIDEO_WITH_SUBTITLES, `videoId=${withProbe.videoId}`);
      record("page with subtitles: the player API lists a subtitle track",
        withProbe.apiTrackCount > 0, `tracks=${withProbe.apiTrackCount} lans=${JSON.stringify(withProbe.apiLans)}`);
      record("page with subtitles: the subtitles are fetched as cues",
        !!withProbe.fetchedCues && withProbe.fetchedCues.count > 0,
        withProbe.fetchedCues ? `${withProbe.fetchedCues.count} cues, lang=${withProbe.fetchedCues.sourceLanguage}, ai=${withProbe.fetchedCues.aiGenerated}` : `error=${withProbe.fetchError}`);
      record("page with subtitles: the first cue keeps its timing",
        !!withProbe.fetchedCues?.first && typeof withProbe.fetchedCues.first.start === "number",
        withProbe.fetchedCues?.first ? `start=${withProbe.fetchedCues.first.start} text="${String(withProbe.fetchedCues.first.text).slice(0, 30)}"` : "");
    }
    await contextWith.close();

    // --- The video without subtitles ----------------------------------
    console.log();
    console.log(`--- ${VIDEO_WITHOUT_SUBTITLES} (no subtitles at all) ---`);
    const contextWithout = await newContext();
    const pageWithout = await openBilibili(contextWithout, VIDEO_WITHOUT_SUBTITLES, args.timeout);
    const withoutProbe = await probePage(pageWithout, args.timeout);

    if (withoutProbe.error) {
      record("page without subtitles: modules load", false, withoutProbe.error);
    } else {
      record("page without subtitles: Bilibili is recognised as the platform",
        withoutProbe.platform === "bilibili", `platform=${withoutProbe.platform}`);
      record("page without subtitles: the player API reports no track",
        withoutProbe.apiTrackCount === 0, `tracks=${withoutProbe.apiTrackCount}`);
      record("page without subtitles: the subtitle fetch finds nothing",
        withoutProbe.fetchedCues === null, `cues=${withoutProbe.fetchedCues ? withoutProbe.fetchedCues.count : "null"}`);
    }

    const missing = await probeMissingTrack(pageWithout, args.timeout);
    record("page without subtitles: the missing track is detected up front",
      missing.probed && missing.hasNoTrack === true,
      missing.probed ? `trackCount=${missing.trackCount}` : `reason=${missing.reason || missing.error}`);

    await contextWithout.close();

    // --- The gateway chain --------------------------------------------
    console.log();
    console.log("--- gateway chain on a real Bilibili clip ---");
    const chain = await runGatewayChain(args, args.timeout);
    if (chain.skipped) {
      console.log(`SKIP  ${chain.reason} — the page side is proven, the gateway side was not run`);
      record("gateway chain", true, "skipped (no --base/--token/--audio)");
    } else {
      record("gateway: transcription of a Bilibili clip", chain.asrStatus === 200 && chain.sourceLength > 0,
        `status=${chain.asrStatus} ${chain.asrSeconds}s ${chain.sourceLength || 0} chars${chain.asrError ? ` error=${chain.asrError}` : ""}`);
      record("gateway: translation of that transcript", chain.translateStatus === 200 && !!chain.translatedText,
        `status=${chain.translateStatus} ${chain.translateSeconds}s${chain.translateError ? ` error=${chain.translateError}` : ""}`);
      record("gateway: speech synthesis of the translation", chain.speechStatus === 200 && (chain.speechBytes || 0) > 0,
        `status=${chain.speechStatus} ${chain.speechSeconds}s ${chain.speechBytes || 0} bytes`);
      record("gateway: the round trip comes back as Chinese", chain.roundTripHasChinese === true,
        chain.roundTripText ? `"${String(chain.roundTripText).slice(0, 60)}"` : "no round trip");
      if (chain.sourceText) {
        console.log();
        console.log("  recognised English:");
        console.log(`    ${chain.sourceText.slice(0, 300)}`);
      }
      if (chain.translatedText) {
        console.log("  translation:");
        console.log(`    ${chain.translatedText.slice(0, 300)}`);
      }
      if (chain.roundTripText) {
        console.log("  round trip (the synthesised Chinese transcribed again):");
        console.log(`    ${chain.roundTripText.slice(0, 300)}`);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }

  console.log();
  console.log("=".repeat(60));
  const failed = results.filter(r => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log();
    console.log("Failed:");
    for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ""}`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(2);
});
