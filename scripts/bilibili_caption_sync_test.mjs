/**
 * The caption tier on a real Bilibili page: are the lines shown when they
 * are said?
 *
 * The subtitle track is read, the lines are translated, and the line that
 * is due is put on the screen. Whether it lands on the right moment is
 * the question here, because a line that is a second early or late still
 * looks smooth: the viewer reads it as part of the video and does not
 * notice that it does not match what is being said.
 *
 * So the check compares two things at the same moment: the line the
 * track says should be on screen, and the line that is on screen.
 *
 *   node scripts/bilibili_caption_sync_test.mjs
 *
 * The Bilibili cookie is read from the local bili-cli credential store.
 * The player only lists subtitle tracks for a signed in visitor, so
 * without it the check is reported as skipped rather than failed.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXTENSION_DIR = path.join(REPO_ROOT, "extension");
const VIDEO = "BV1BJgC6yE3s";   // Has Chinese subtitles.
// The video's own language, and the one the lines are wanted in.
const SOURCE_LANGUAGE = "zh";
const TARGET_LANGUAGE = process.env.LUMEO_TARGET_LANGUAGE || "zh";

const results = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  return ok;
}

function skip(name, detail) {
  results.push({ name, ok: true, skipped: true, detail });
  console.log(`SKIP  ${name}${detail ? `  — ${detail}` : ""}`);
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

/**
 * Ask the content script's own world what it sees.
 *
 * The extension's globals are not visible from the page, so the question
 * goes through the background's scripting API.
 */
/**
 * Ask the content script's own world a question.
 *
 * The question is written out as a function and handed to executeScript
 * as one. It cannot be built at runtime: the service worker's content
 * security policy does not allow unsafe-eval, and a function cannot
 * cross the boundary that Playwright's evaluate draws either.
 */
async function ask(worker) {
  return worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
    if (!tab) return { error: "no bilibili tab" };
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "ISOLATED",
      func: () => {
        const sm = window.LumeoSessionManager;
        const session = sm?.getSession?.();
        const cues = session?.pipeline?.cues || session?.cues || [];
        const video = document.querySelector("video");
        const t = Number(video?.currentTime) || 0;
        const due = cues.filter((c) => Number(c.start) <= t && t < Number(c.end || c.start + 4));
        const shown = document.querySelector(".ec-target-translated, .ec-target-source");
        const translated = document.querySelector(".ec-target-translated");
        const source = document.querySelector(".ec-target-source");
        return {
          type: session?.type || null,
          cueCount: cues.length,
          translatedCount: cues.filter((c) => c.translated).length,
          sample: cues.slice(0, 2).map((c) => ({ text: c.text, translated: c.translated })),
          t,
          due: due.length ? due[0].text : "",
          dueTranslated: due.length ? (due[0].translated || "") : "",
          shown: (shown?.innerText || "").trim(),
          shownTranslated: (translated?.innerText || "").trim(),
          shownSource: (source?.innerText || "").trim(),
        };
      },
    });
    return result[0]?.result;
  });
}

async function main() {
  console.log("Lumeo — the caption lines against the picture, on Bilibili");
  console.log("=".repeat(64));
  console.log(`Extension : ${EXTENSION_DIR}`);
  console.log(`Video     : ${VIDEO}`);
  console.log();

  const cookies = readBilibiliCookies();
  if (cookies.length) console.log("Signed in to Bilibili");
  else console.log("No Bilibili cookie — the subtitle track is not listed without one");

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumeo-cap-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,   // Chrome refuses to load an extension headless.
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

  try {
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

    // When the target is the video's own language the track is used as it
    // is. When it is another language, the lines are translated first, and
    // the check then looks at the translation.
    await worker.evaluate(async ({ target }) => {
      await chrome.storage.local.set({ tier: "caption", targetLanguage: target });
    }, { target: TARGET_LANGUAGE });

    const page = await context.newPage();
    await page.goto(`https://www.bilibili.com/video/${VIDEO}/`, {
      waitUntil: "domcontentloaded", timeout: 60000,
    });
    await page.waitForTimeout(3500);

    // The picture is started first, the way a viewer would.
    await page.evaluate(async () => {
      const video = document.querySelector("video");
      if (!video) return;
      video.currentTime = 8;
      try { await video.play(); } catch {}
    });
    await page.waitForTimeout(1200);

    await page.evaluate(() => {
      document.querySelector("[data-lumeo-toggle-session]")?.click();
    });
    // Translating takes longer than reading the track as it is, so the
    // wait is longer than it needs to be for the direct case.
    await page.waitForTimeout(TARGET_LANGUAGE === SOURCE_LANGUAGE ? 10000 : 20000);

    const state = await ask(worker);

    if (!cookies.length) {
      skip("the subtitle track is read", "not signed in to Bilibili");
    } else {
      record("the subtitle track is read",
        state?.cueCount > 0,
        state?.cueCount ? `${state.cueCount} lines` : "no lines were read");
      record("the session is the caption tier", state?.type === "caption", `type=${state?.type}`);
    }

    // Now the question that matters: is the line on screen the line that
    // belongs to this moment?
    const samples = [];
    for (let i = 0; i < 16; i += 1) {
      await page.waitForTimeout(900);
      const sample = await ask(worker);
      if (sample && !sample.error) samples.push(sample);
    }

    console.log();
    console.log("   time | the line the track says   | the line on screen");
    for (const s of samples) {
      console.log(
        String(s.t.toFixed(1)).padStart(7),
        "|",
        String(s.due || "-").slice(0, 26).padEnd(28),
        "|",
        String(s.shown || "(nothing)").slice(0, 28),
      );
    }
    console.log();

    // Only the moments where the track says a line is due can be checked.
    // When the lines are translated, the text on screen is the translation,
    // so that is what has to match.
    const comparable = samples.filter((s) => s.due);
    const matched = comparable.filter((s) => {
      const expected = TARGET_LANGUAGE === SOURCE_LANGUAGE ? s.due : (s.dueTranslated || s.due);
      const shown = s.shownTranslated || s.shown;
      return shown && expected && shown.includes(expected);
    });
    if (!comparable.length) {
      skip("the line on screen matches the line being said", "no line was due during the check");
    } else {
      record("the line on screen matches the line being said",
        matched.length === comparable.length,
        `${matched.length}/${comparable.length} moments agreed`);
    }
    // And there must be something on screen at all, or the check above
    // would pass by having nothing to disagree with.
    const withText = samples.filter((s) => s.shown);
    record("something is on screen while the video plays",
      withText.length > 0,
      `${withText.length}/${samples.length} moments had a line`);
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  console.log();
  console.log("=".repeat(64));
  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped);
  console.log(`${results.length - failed.length - skipped.length}/${results.length - skipped.length} checks passed`
    + (skipped.length ? ` (${skipped.length} skipped)` : ""));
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
