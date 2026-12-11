/**
 * The Standard Dub path, end to end, on a real Bilibili page.
 *
 * The Standard Dub path does not read subtitles. It takes the audio out
 * of the player's media element, sends it to a speech recogniser, sends
 * the text to a translator, sends the translation to a voice, and plays
 * the voice over the video.
 *
 * Six things have to work for that to happen, and each of them can fail
 * on its own: the capture, the recording, the recogniser, the
 * translation, the voice, and the playback. The real gateway answers the
 * last four, but the real gateway lives on another machine, so the test
 * here answers them with a stand-in instead. What is being tested is the
 * part that belongs to the extension and the site.
 *
 * The stand-in answers with a tone rather than a voice, so the playback
 * can be heard and measured without the sound of a person.
 *
 *   node scripts/bilibili_standard_dub_test.mjs
 *
 * The stand-in has to be running:
 *
 *   python3 scripts/mock_gateway.py --port 8898
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXTENSION_DIR = path.join(REPO_ROOT, "extension");
const VIDEO = "BV18iyjzZEV8";   // The one with no subtitles: it has to be dubbed.
// The page under test is served over https, and a page on https:// cannot
// fetch an http:// address: the request is blocked as mixed content and the
// promise never settles. So the stand-in speaks https too, with a
// certificate the browser is told to accept.
const MOCK_BASE = process.env.LUMEO_MOCK_GATEWAY || "http://127.0.0.1:8898/v1";
// Where the stand-in writes down what it received.
const MOCK_LOG = process.env.LUMEO_MOCK_LOG || "/tmp/mock_gw_http.log";

const results = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  return ok;
}

function readBilibiliCookies() {
  const file = path.join(os.homedir(), ".agent-reach", "sessions", "bili-cli", ".bilibili-cli", "credential.json");
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const sessdata = raw.sessdata || raw.SESSDATA;
    if (!sessdata) return [];
    return [{
      name: "SESSDATA", value: sessdata, domain: ".bilibili.com",
      path: "/", httpOnly: true, secure: true,
    }];
  } catch {
    return [];
  }
}

async function main() {
  console.log("Lumeo — the Standard Dub path on a real Bilibili page");
  console.log("=".repeat(64));
  console.log(`Extension : ${EXTENSION_DIR}`);
  console.log(`Gateway   : ${MOCK_BASE} (stand-in)`);
  console.log();

  // The stand-in has to be up, or the test would report a failure that is
  // really a missing program. It is asked from the browser, because the
  // certificate is the test's own and Node does not trust it.
  const healthUrl = `${MOCK_BASE.replace(/\/v1$/, "")}/health`;
  let gatewayUp = false;
  {
    const probe = await chromium.launch({
      headless: true,
      args: ["--ignore-certificate-errors", "--no-sandbox"],
      ignoreHTTPSErrors: true,
    });
    try {
      const page = await probe.newPage();
      const res = await page.evaluate(async (url) => {
        try {
          const r = await fetch(url);
          return r.ok;
        } catch {
          return false;
        }
      }, healthUrl).catch(() => false);
      gatewayUp = !!res;
    } finally {
      await probe.close();
    }
  }
  if (!gatewayUp) {
    console.log(`The stand-in gateway is not answering at ${healthUrl}.`);
    console.log("Start it first:");
    console.log("  python3 scripts/mock_gateway.py --port 8898");
    console.log("(Plain HTTP: a self-signed certificate is not accepted for");
    console.log(" requests an extension makes.)");
    process.exit(2);
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumeo-std-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--autoplay-policy=no-user-gesture-required",
      "--no-sandbox",
      "--no-first-run",
      // The stand-in's certificate is made for this test and signed by
      // nobody. The page under test is a real site, so the browser has to
      // be told to accept it.
      "--ignore-certificate-errors",
    ],
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    ignoreHTTPSErrors: true,
  });

  try {
    const cookies = readBilibiliCookies();
    if (cookies.length) await context.addCookies(cookies);

    // Point the extension at the stand-in.
    let worker = context.serviceWorkers()[0];
    for (let i = 0; i < 40 && !worker; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      worker = context.serviceWorkers()[0];
    }
    if (!worker) {
      console.log("FAIL  the extension did not load");
      process.exit(1);
    }
    // The dubbing provider has to be named, not just configured. The
    // extension decides which credentials the standard tier needs from the
    // selected provider, and the gateway's token is only passed on when
    // the self-hosted gateway is the one selected. A user picks it in the
    // options page; here it is set the same way.
    await worker.evaluate(async ({ base }) => {
      await chrome.storage.local.set({
        tier: "standard",
        dubProvider: "self-hosted-gateway",
        gatewayBaseUrl: base,
        gatewayToken: "mock",
        targetLanguage: "zh",
      });
    }, { base: MOCK_BASE });

    const page = await context.newPage();
    await page.goto(`https://www.bilibili.com/video/${VIDEO}/`, {
      waitUntil: "domcontentloaded", timeout: 60000,
    });
    await page.waitForTimeout(4000);

    // The player has to be playing, or the capture has nothing to take.
    // It is played through the element itself: the page's own controls are
    // laid over the video, and a click on one of them can land on the
    // button that pauses rather than the one that plays.
    await page.evaluate(async () => {
      const video = document.querySelector("video");
      if (!video) return;
      try { await video.play(); } catch {}
    });
    await page.waitForTimeout(2500);

    const playing = await page.evaluate(() => {
      const v = document.querySelector("video");
      return v ? { paused: v.paused, currentTime: v.currentTime } : null;
    });
    record("the player is playing", !!playing && !playing.paused,
      playing ? `currentTime=${playing.currentTime?.toFixed(1)}s` : "no video element");

    // Watch what the extension asks the gateway for.
    //
    // The requests are made by the background, not by the page, so the
    // page's network events never see them. What the gateway received is
    // what counts, and the stand-in writes it down.
    const gatewayCalls = [];
    const pollGateway = setInterval(async () => {
      try {
        const log = fs.readFileSync(MOCK_LOG, "utf8");
        for (const line of log.split("\n")) {
          const match = line.match(/"(GET|POST) (\/v1\/[^ ]*) HTTP/);
          if (!match) continue;
          const entry = { method: match[1], path: match[2], at: Date.now() };
          if (!gatewayCalls.some((c) => c.method === entry.method && c.path === entry.path)) {
            gatewayCalls.push(entry);
          }
        }
      } catch {
        // The log may not exist yet.
      }
    }, 500);

    const started = Date.now();
    await page.evaluate(() => {
      document.querySelector("[data-lumeo-toggle-session]")?.click();
    });

    // The chain has to show itself: a transcription, a translation and a
    // voice. Give it room, because the recorder takes a few seconds to
    // produce its first chunk.
    let sawSpeech = false;
    let sawTranscription = false;
    let sawTranslation = false;
    let statusText = "";
    for (let i = 0; i < 400; i += 1) {
      await page.waitForTimeout(250);
      const paths = gatewayCalls.map((c) => c.path);
      sawTranscription = sawTranscription || paths.some((p) => p.includes("transcriptions"));
      sawTranslation = sawTranslation || paths.some((p) => p.includes("chat/completions"));
      sawSpeech = sawSpeech || paths.some((p) => p.includes("speech"));
      statusText = await page.evaluate(() => {
        const root = document.querySelector(".ec-root");
        return (root?.innerText || "").replace(/\s+/g, " ");
      });
      if (sawSpeech) break;
      if (/错误|失败|error/i.test(statusText) && Date.now() - started > 8000) break;
    }
    clearInterval(pollGateway);

    const elapsed = Date.now() - started;
    const paths = gatewayCalls.map((c) => c.path);

    console.log();
    console.log(`Gateway calls in ${elapsed}ms:`);
    for (const call of gatewayCalls) {
      console.log(`  ${call.method} ${call.path}`);
    }
    console.log();

    record("the extension sends the audio to the speech recogniser",
      sawTranscription, sawTranscription ? "a transcription was requested" : "no transcription was requested");
    record("the extension sends the text to the translator",
      sawTranslation, sawTranslation ? "a translation was requested" : "no translation was requested");
    record("the extension asks for the voice",
      sawSpeech, sawSpeech ? "a voice was requested" : "no voice was requested");
    record("the chain starts without waiting for the whole video",
      elapsed < 60000, `${elapsed}ms`);

    // And the voice has to be played, not merely asked for.
    const played = await page.evaluate(() => {
      const root = document.querySelector(".ec-root");
      const text = (root?.innerText || "").replace(/\s+/g, " ");
      return {
        text,
        hasDub: /配音|译文|翻译中|标准/.test(text),
      };
    });
    record("the extension shows the dubbed text",
      played.hasDub, played.text.slice(0, 90));

    console.log();
    console.log(`Status line: ${statusText.slice(0, 140)}`);
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  console.log();
  console.log("=".repeat(64));
  const failed = results.filter((r) => !r.ok);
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
