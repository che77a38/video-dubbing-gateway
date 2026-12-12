/**
 * The Standard Dub path on a real Bilibili page.
 *
 * The Standard Dub path does not read subtitles: it listens to the video's
 * own audio and sends it to a speech recogniser. So it depends on
 * something the caption path does not: the extension has to be able to
 * take the audio out of the player's media element.
 *
 * Bilibili serves its video as segmented streams, so whether the element
 * hands over an audio track at all is a question about the site, not about
 * the extension. This script asks it on the real page, with the real
 * extension loaded, and reports what it found.
 *
 *   node scripts/bilibili_capture_test.mjs
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXTENSION_DIR = path.join(REPO_ROOT, "extension");
const VIDEO = "BV18iyjzZEV8";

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
  console.log("Lumeo — the audio capture on a real Bilibili page");
  console.log("=".repeat(64));

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumeo-cap-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--autoplay-policy=no-user-gesture-required",
      "--no-sandbox",
      "--no-first-run",
    ],
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });

  let failed = 0;
  try {
    const cookies = readBilibiliCookies();
    if (cookies.length) await context.addCookies(cookies);

    const page = await context.newPage();
    await page.goto(`https://www.bilibili.com/video/${VIDEO}/`, {
      waitUntil: "domcontentloaded", timeout: 60000,
    });
    await page.waitForTimeout(4000);

    // The player is not playing yet, so it is started the way a viewer
    // would: by clicking the play button.
    await page.evaluate(() => {
      const play = document.querySelector(".bpx-player-ctrl-play, .bpx-video-play, .video-control-bar-play");
      if (play) play.click();
    });
    await page.waitForTimeout(3000);

    // Ask the page which element the extension would use, and whether that
    // element can hand over its audio.
    const probe = await page.evaluate(async () => {
      const out = { videos: [] };
      for (const v of Array.from(document.querySelectorAll("video"))) {
        const info = {
          cls: (v.className || "").toString().slice(0, 60),
          hasCapture: typeof v.captureStream === "function" || typeof v.mozCaptureStream === "function",
          paused: v.paused,
          readyState: v.readyState,
          duration: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
          audioTracks: 0,
        };
        try {
          const grab = v.captureStream || v.mozCaptureStream;
          if (typeof grab === "function") {
            const stream = grab.call(v);
            info.audioTracks = stream.getAudioTracks().length;
            stream.getTracks().forEach((t) => t.stop());
          }
        } catch (err) {
          info.error = String(err).slice(0, 80);
        }
        out.videos.push(info);
      }
      return out;
    });

    console.log();
    console.log("The media elements on the page:");
    for (const v of probe.videos) {
      console.log(`  class="${v.cls}" paused=${v.paused} readyState=${v.readyState}`
        + ` duration=${v.duration}s canCapture=${v.hasCapture} audioTracks=${v.audioTracks}`
        + (v.error ? ` error=${v.error}` : ""));
    }

    const usable = probe.videos.filter((v) => v.hasCapture && v.audioTracks > 0);
    if (usable.length) {
      console.log();
      console.log(`PASS  the player can hand over its audio — ${usable.length} element(s) with an audio track`);
    } else {
      console.log();
      console.log("FAIL  the player cannot hand over its audio");
      failed = 1;
    }

    // The Realtime tier takes its audio the same way, through the same
    // call, so this covers it too. It talks to a different service and
    // needs a key, so the tier as a whole cannot be run here - but the
    // part that belongs to the page, which is finding the element and
    // taking the audio out of it, is the same part.
    console.log();
    console.log("The Realtime tier takes its audio through the same call, so this");
    console.log("covers the part of it that belongs to the page: finding the");
    console.log("element and taking the audio out of it. The rest of that tier");
    console.log("talks to a different service and needs a key of its own, so it");
    console.log("cannot be run here.");

    // The extension's own view: which element does the adapter pick, and
    // can that one be captured?
    let worker = context.serviceWorkers()[0];
    for (let i = 0; i < 40 && !worker; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      worker = context.serviceWorkers()[0];
    }
    if (worker) {
      const inWorld = await worker.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
        if (!tab) return { error: "no tab" };
        const result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "ISOLATED",
          func: () => {
            const adapter = window.LumeoPlatformAdapters?.getAdapter?.();
            const video = adapter?.getVideoElement?.();
            let audioTracks = null;
            let error = null;
            try {
              const grab = video?.captureStream || video?.mozCaptureStream;
              if (typeof grab === "function") {
                const stream = grab.call(video);
                audioTracks = stream.getAudioTracks().length;
                stream.getTracks().forEach((t) => t.stop());
              }
            } catch (err) {
              error = String(err).slice(0, 80);
            }
            return {
              adapter: adapter?.name,
              found: !!video,
              cls: (video?.className || "").toString().slice(0, 60),
              paused: video?.paused,
              readyState: video?.readyState,
              audioTracks,
              error,
            };
          },
        });
        return result[0]?.result;
      });
      console.log();
      console.log("What the extension picks:");
      console.log("  " + JSON.stringify(inWorld));
      if (inWorld?.audioTracks > 0) {
        console.log();
        console.log("PASS  the element the extension uses can hand over its audio");
      } else {
        console.log();
        console.log("FAIL  the element the extension uses cannot hand over its audio");
        failed = 1;
      }
    }
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  console.log();
  console.log("=".repeat(64));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(2);
});
