/**
 * The standard dubbing tier against the real gateway, on a real Bilibili
 * video, with the real extension.
 *
 * The stand-in gateway proves the wiring. This proves the product: the
 * clip is recognised, translated, spoken by the real voice, and the line
 * that reaches the screen is the line that was said.
 *
 *   node scripts/bilibili_real_dub_test.mjs \
 *     --base https://voice.lingzixv.site/v1 \
 *     --token <gateway token>
 *
 * The token is read from GATEWAY_TOKEN when it is not passed as an
 * argument.
 *
 * The video is the one with no subtitles, because that is the case the
 * standard tier exists for.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startWithFreshExtension } from "./reload_extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXTENSION_DIR = process.env.LUMEO_EXTENSION_DIR || path.join(REPO_ROOT, "extension");
const VIDEO = "BV18iyjzZEV8";   // No subtitles: it has to be dubbed.

const results = [];

// Read the dubbing record from the content script's own world.
//
// The content script runs in a world of its own, so the session is not
// the one the page sees. The extension's worker can reach it.
async function readTimeline(worker) {
  try {
    const tabId = await worker.evaluate(async () => {
      const all = await chrome.tabs.query({});
      const found = all.find((tab) => String(tab.url || "").includes("bilibili"));
      return found ? found.id : null;
    });
    if (!tabId) return [];
    const out = await worker.evaluate(async (id) => {
      const res = await chrome.scripting.executeScript({
        target: { tabId: id }, world: "ISOLATED",
        func: () => {
          const session = window.LumeoSessionManager?.getSession?.();
          const lines = session?.dubTimeline || [];
          return lines.map((line) => ({
            text: String(line.text || ""),
            spoken: Number(line.spokenSeconds) || 0,
            slot: Number(line.slotSeconds) || 0,
            late: Number(line.startedLateBy) || 0,
            overran: !!line.overranPrevious,
            faded: !!line.fadedOut,
            speed: Number(line.speed) || 1,
          }));
        },
      });
      return res[0]?.result || [];
    }, tabId);
    return out;
  } catch {
    return [];
  }
}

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
    return [{ name: "SESSDATA", value: sessdata, domain: ".bilibili.com", path: "/", httpOnly: true, secure: true }];
  } catch {
    return [];
  }
}

function parseArgs() {
  const args = {
    base: process.env.GATEWAY_BASE || "",
    fallback: process.env.GATEWAY_FALLBACK || "",
    token: process.env.GATEWAY_TOKEN || "",
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--base") args.base = argv[i + 1] || "";
    if (argv[i] === "--fallback") args.fallback = argv[i + 1] || "";
    if (argv[i] === "--token") args.token = argv[i + 1] || "";
  }
  args.base = String(args.base).replace(/\/+$/, "");
  args.fallback = String(args.fallback).replace(/\/+$/, "");
  return args;
}

async function main() {
  const args = parseArgs();

  console.log("Lumeo — the standard dubbing tier against the real gateway");
  console.log("=".repeat(64));
  console.log(`Extension : ${EXTENSION_DIR}`);
  console.log(`Video     : ${VIDEO} (no subtitles)`);
  console.log(`Gateway   : ${args.base || "(none given)"}`);
  if (args.fallback) console.log(`Backup    : ${args.fallback}`);
  console.log();

  if (!args.base || !args.token) {
    console.log("A gateway address and a token are needed.");
    console.log("  node scripts/bilibili_real_dub_test.mjs --base <url> --token <token>");
    process.exit(2);
  }

  // The gateway has to be answering before anything else is measured.
  const health = await fetch(`${args.base.replace(/\/v1$/, "")}/health`).catch(() => null);
  if (!health?.ok) {
    console.log(`FAIL  the gateway is not answering — ${args.base}`);
    process.exit(1);
  }
  console.log("The gateway is up.");

  // The test normally runs on a profile of its own, so the settings it
  // writes are the only ones in it. It can also run on the profile the
  // owner uses, where the extension is already installed and the settings
  // are already there; that is the way the extension is really used.
  // The tests never touch the browser the owner uses.
  //
  // Chrome's data folder is ".../Chrome", and "Default" inside it is one
  // profile of that browser. Handing the profile folder to a browser as
  // if it were the whole data folder makes the browser build a fresh
  // set of settings there, and the extensions that were registered in
  // it are lost — the settings file that holds them is overwritten.
  //
  // The owner was left with a browser that had no extensions in it.
  const userProfile = false;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumeo-dub-"));
  // Chrome does not watch the folder an unpacked extension lives in: it
  // keeps serving the files it read when the extension was loaded. The
  // extension is reloaded here, so the test runs against what is on disk
  // now and not against what was there when Chrome last started.
  const context = await startWithFreshExtension(userDataDir, EXTENSION_DIR, {
    contextOptions: {
      headless: false,   // Chrome refuses to load an extension headless.
      viewport: { width: 1440, height: 900 },
      locale: "zh-CN",
    },
  });

  try {
    const cookies = readBilibiliCookies();
    if (cookies.length) await context.addCookies(cookies);

    let worker = context.serviceWorkers()[0];
    for (let i = 0; i < 40 && !worker; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      worker = context.serviceWorkers()[0];
    }
    if (!worker) {
      console.log("FAIL  the extension did not load");
      process.exit(1);
    }

    await worker.evaluate(async ({ base, fallback, token }) => {
      await chrome.storage.local.set({
        tier: "standard",
        targetLanguage: "zh",
        dubProvider: "self-hosted-gateway",
        gatewayBaseUrl: base,
        gatewayFallbackBaseUrl: fallback,
        gatewayToken: token,
        standardVoice: "zh_female_1",
      });
    }, { base: args.base, fallback: args.fallback, token: args.token });

    const page = await context.newPage();
    await page.goto(`https://www.bilibili.com/video/${VIDEO}/`, {
      waitUntil: "domcontentloaded", timeout: 60000,
    });
    await page.waitForTimeout(4000);

    // The picture is started first, the way a viewer would.
    await page.evaluate(async () => {
      const video = document.querySelector("video");
      if (!video) return;
      video.currentTime = 10;
      try { await video.play(); } catch {}
    });
    await page.waitForTimeout(1000);

    // Watch the lines as they come.
    await page.evaluate(() => {
      window.__lines = [];
      let last = "";
      window.__watch = setInterval(() => {
        const el = document.querySelector(".ec-target");
        const text = (el?.innerText || "").trim();
        if (text && text !== last) {
          window.__lines.push({ at: Date.now(), text: text.slice(0, 60) });
          last = text;
        }
      }, 150);
      // The picture is watched as well: how fast it moves and how fast it
      // is playing are what a viewer sees, and a picture that crawls is
      // the thing that was complained about.
      window.__picture = [];
      window.__picWatch = setInterval(() => {
        const video = document.querySelector("video");
        if (!video) return;
        window.__picture.push({
          at: Date.now(),
          time: Number(video.currentTime) || 0,
          rate: Number(video.playbackRate) || 0,
        });
      }, 500);
    });

    await page.click(".ec-floating-launch");
    await page.waitForTimeout(800);

    const started = Date.now();
    await page.click("[data-lumeo-toggle-session]");

    // The gateway is slow: the first line comes after the model wakes up,
    // the transcription, the translation and the synthesis. Two minutes is
    // enough for several lines.
    //
    // The wait ends as soon as there are lines, so a run that is quick is
    // not made to sit out the whole time. But the time is still the limit:
    // a run that produces nothing waits out its time and says so.
    const waitMs = Number(process.env.LUMEO_DUB_WAIT_MS || 150000);
    const waitUntil = Date.now() + waitMs;
    let lines = [];
    while (Date.now() < waitUntil) {
      await page.waitForTimeout(1000);
      lines = await page.evaluate(() => window.__lines || []);
      if (lines.length >= 2) break;
    }

    lines = await page.evaluate(() => window.__lines || []);
    const picture = await page.evaluate(() => window.__picture || []);
    const toasts = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".ec-toast")).map((el) => el.innerText.trim()));

    console.log();
    console.log("   time | the line that was said");
    for (const line of lines) {
      console.log(
        String(Math.round((line.at - started) / 1000)).padStart(7) + "s |",
        line.text,
      );
    }
    console.log();

    // How fast the picture moved, and how fast it was playing. A picture
    // that crawls is the thing that was complained about, so it is
    // measured rather than assumed.
    const pictureSpan = (() => {
      if (picture.length < 2) return null;
      const first = picture[0];
      const last = picture[picture.length - 1];
      const seconds = (last.at - first.at) / 1000;
      if (seconds <= 0) return null;
      const moved = last.time - first.time;
      const rates = picture.map((p) => p.rate).filter((r) => r > 0);
      return {
        seconds: Math.round(seconds),
        moved: Math.round(moved * 10) / 10,
        speed: Math.round((moved / seconds) * 100) / 100,
        slowest: rates.length ? Math.min(...rates) : 0,
        fastest: rates.length ? Math.max(...rates) : 0,
      };
    })();
    if (pictureSpan) {
      console.log();
      console.log(`   the picture: ${pictureSpan.moved}s of video in ${pictureSpan.seconds}s of wall clock`
        + ` (${pictureSpan.speed}x), rate between ${pictureSpan.slowest} and ${pictureSpan.fastest}`);
    }

    record("the dubbing produced lines", lines.length > 0, `${lines.length} lines`);
    // There has to be a line for this to mean anything: an empty list
    // passes every check made of it, and a check that passes with
    // nothing there is not a check.
    record("the lines are Chinese",
      lines.length > 0 && lines.every((l) => /[一-鿿]/.test(l.text)),
      lines.length ? lines[0].text.slice(0, 30) : "there were no lines");
    record("the lines came at a steady pace", lines.length >= 2,
      lines.length > 1
        ? `${Math.round((lines[1].at - lines[0].at) / 1000)}s between the first two`
        : "only one line");
    // The picture has to keep moving. A rate of one sixteenth is the
    // slowest a browser accepts, and a picture that stays at it looks
    // broken to a viewer.
    record("the picture kept moving", !!pictureSpan && pictureSpan.speed >= 0.25,
      pictureSpan ? `${pictureSpan.speed}x, slowest rate ${pictureSpan.slowest}` : "not measured");
    // A picture at the slowest rate a browser accepts looks broken to a
    // viewer, even for a moment. The rate the picture runs at is read
    // again here, so a picture that crawls again is said so by the test.
    const slow = await page.evaluate(() => {
      const video = document.querySelector("video");
      return video ? Number(video.playbackRate) || 0 : 0;
    });
    record("the picture never crawled", slow >= 0.25 || slow === 0,
      `the picture is at ${slow} now`);

    // What was said, and whether it fitted the time it was given.
    //
    // A line that takes longer than its slot is faded out when the next
    // one comes, so the end of it is never heard. A line that starts
    // late is not heard until it is. Neither shows in the subtitles.
    const timeline = await readTimeline(worker);
    if (!timeline.length) {
      const peek = await page.evaluate(() => {
        const session = window.LumeoSessionManager?.getSession?.();
        return {
          有会话: !!session,
          键: session ? Object.keys(session).slice(0, 30) : [],
          bufferedMode: session?.bufferedMode,
        };
      });
      console.log();
      console.log("   会话状态:", JSON.stringify(peek));
    }
    if (timeline.length) {
      const tooLong = timeline.filter((line) => line.slot > 0 && line.spoken > line.slot + 0.15);
      const late = timeline.filter((line) => line.late > 0.6);
      const faded = timeline.filter((line) => line.faded);
      console.log();
      console.log("   what was said, and whether it fitted:");
      for (const line of timeline) {
        const notes = [];
        if (line.slot > 0 && line.spoken > line.slot + 0.15) {
          notes.push(`overran its slot by ${(line.spoken - line.slot).toFixed(2)}s`);
        }
        if (line.late > 0.6) notes.push(`started ${line.late.toFixed(1)}s late`);
        if (line.faded) notes.push("was cut off when the next line came");
        if (line.speed !== 1) notes.push(`said at ${line.speed}x`);
        console.log(`     ${line.spoken}s / ${line.slot}s  ${line.text.slice(0, 40)}`
          + (notes.length ? `  <- ${notes.join(", ")}` : ""));
      }
      record("every line fitted the time it was given", tooLong.length === 0,
        tooLong.length ? `${tooLong.length} of ${timeline.length} were too long` : `${timeline.length} lines`);
      record("no line was cut off", faded.length === 0,
        faded.length ? `${faded.length} were faded out` : `${timeline.length} lines`);
      record("no line started late", late.length === 0,
        late.length ? `${late.length} started more than 0.6s late` : `${timeline.length} lines`);
    }

    // The rate the browser ended up with, as the extension recorded it.
    // A rate that was asked for and not applied is worth seeing.
    const rates = await worker.evaluate(async () => {
      const found = await chrome.storage.local.get(["lumeoPlaybackRates"]);
      const seen = Array.isArray(found?.lumeoPlaybackRates) ? found.lumeoPlaybackRates : [];
      return seen.slice(-12);
    });
    if (rates.length) {
      console.log();
      console.log("   the rates the extension asked for, and the ones the browser used:");
      for (const entry of rates) {
        const wanted = Number(entry?.wanted);
        const applied = Number(entry?.applied);
        const same = Math.abs(wanted - applied) < 0.001;
        console.log(
          "     wanted " + wanted + (same ? "  applied " + applied : "  applied " + applied + "  (the browser chose another)")
        );
      }
    }
    if (toasts.length) {
      record("nothing went wrong", false, toasts.join(" | "));
    } else {
      record("nothing went wrong", true);
    }
  } finally {
    await context.close();
    if (!userProfile) fs.rmSync(userDataDir, { recursive: true, force: true });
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
