/**
 * The extension itself, on a real Bilibili page.
 *
 * The other end-to-end script asks the extension's modules what they see.
 * This one loads the whole extension the way Chrome does, opens Bilibili
 * with it, and drives the extension's own controls. What it proves is the
 * part no unit test can reach: that the pieces fit together on the real
 * site, with the real manifest and the real content script, in the
 * extension's own isolated world.
 *
 * That last part matters more than it sounds. A content script runs in the
 * extension's isolated world, and a page's globals are not visible there.
 * The ids of the video live on such a global, so the extension has to get
 * them some other way, and it only works if that way is right. A test that
 * evaluates the modules in the page's world would not notice.
 *
 * Chrome loads an unpacked extension only in a persistent context, so this
 * needs a headed browser. The test fails if the extension cannot be loaded,
 * because a silently missing extension would make every other check
 * meaningless.
 *
 *   node scripts/bilibili_extension_test.mjs
 *
 * The Bilibili cookie is read from the local bili-cli credential store.
 * Without it the player does not list subtitle tracks, so the subtitle
 * checks are reported as skipped rather than failed.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXTENSION_DIR = path.join(REPO_ROOT, "extension");

const VIDEO_WITH_SUBTITLES = "BV1BJgC6yE3s";
const VIDEO_WITHOUT_SUBTITLES = "BV18iyjzZEV8";

function parseArgs(argv) {
  const args = { timeout: 60000, targetLanguage: "zh" };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--timeout") { args.timeout = Number(value); i += 1; }
    else if (key === "--target") { args.targetLanguage = value; i += 1; }
  }
  return args;
}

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

/**
 * Read the Bilibili cookies so the player lists the subtitle tracks.
 *
 * Only SESSDATA is sent. The whole jar breaks the request: with bili_jct
 * alongside it the player answers with an empty track list even though the
 * session is valid. That was measured on this machine.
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
        name: "SESSDATA", value: sessdata, domain: ".bilibili.com",
        path: "/", httpOnly: true, secure: true,
      }];
    } catch {
      // Try the next location.
    }
  }
  return [];
}

async function launchPersistentContext(args, cookies) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumeo-e2e-"));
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
  if (cookies.length) await context.addCookies(cookies);
  return { context, userDataDir };
}

/** The service worker holds the background half of the extension. */
async function findServiceWorker(context) {
  const existing = context.serviceWorkers()[0];
  if (existing) return existing;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const workers = context.serviceWorkers();
    if (workers.length) return workers[0];
  }
  return null;
}

/**
 * Ask the content script's own isolated world a question.
 *
 * The question is a function that is written in this file and handed to
 * executeScript as a plain function. It cannot be built at runtime: the
 * service worker's content security policy does not allow unsafe-eval, and
 * the same goes for eval inside the injected world. So the function is
 * declared here and serialised with toString, which is how
 * executeScript takes it.
 */
async function inContentScript(worker, fn, arg) {
  return worker.evaluate(async ({ source, payload }) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
    if (!tab) return { error: "no bilibili tab" };
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "ISOLATED",
      func: (src, arg) => {
        // eslint-disable-next-line no-eval
        const fn = eval(`(${src})`);
        return fn(arg);
      },
      args: [source, payload ?? null],
    });
    return result[0]?.result;
  }, { source: fn.toString(), payload: arg ?? null });
}

/**
 * Ask the content script's isolated world what it sees.
 *
 * This one is written out rather than serialised, because the injected
 * world does not allow eval either.
 */
async function probeContentScript(worker) {
  return worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
    if (!tab) return { error: "no bilibili tab" };
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "ISOLATED",
      func: () => ({
        adapter: window.LumeoPlatformAdapters?.getAdapter?.()?.name,
        ids: window.LumeoCaptions?.readBilibiliIds?.(),
        published: !!document.getElementById("lumeo-bilibili-ids"),
        videoCount: document.querySelectorAll("video").length,
        // The panel's own button lives in the YouTube player's controls, so
        // on another site there has to be another way in. Without it there
        // is no way to reach the panel at all.
        floatingButton: (() => {
          const b = document.querySelector(".ec-floating-launch");
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { width: Math.round(r.width), height: Math.round(r.height) };
        })(),
        panelCollapsed: document.querySelector(".ec-root")?.className.includes("is-side-collapsed") ?? null,
      }),
    });
    return result[0]?.result;
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log("Lumeo — the extension itself, on a real Bilibili page");
  console.log("=".repeat(64));
  console.log(`Extension : ${EXTENSION_DIR}`);
  console.log();

  const cookies = await readBilibiliCookies();
  if (cookies.length) console.log("Signed in to Bilibili");
  else console.log("No Bilibili cookie — the subtitle checks will be skipped");

  const { context, userDataDir } = await launchPersistentContext(args, cookies);

  try {
    const worker = await findServiceWorker(context);
    const extensionId = worker ? new URL(worker.url()).host : null;
    record("the extension loads into the browser", !!worker,
      worker ? `service worker at chrome-extension://${extensionId}` : "no service worker found");
    if (!worker) {
      await context.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
      process.exit(1);
    }

    // The target language decides whether the translation has to happen.
    await worker.evaluate(async (language) => {
      await chrome.storage.local.set({ targetLanguage: language, tier: "caption" });
    }, args.targetLanguage);

    // --- The isolated world sees the ids ------------------------------
    // The ids of the video live on a page global, which the content script
    // cannot see. It gets them from a helper that runs in the page's world.
    // If that helper is not there, the ids are null and nothing else works.
    console.log();
    console.log("--- the content script sees the video ---");
    {
      const page = await context.newPage();
      await page.goto(`https://www.bilibili.com/video/${VIDEO_WITHOUT_SUBTITLES}/`, {
        waitUntil: "domcontentloaded", timeout: args.timeout,
      });
      await page.waitForTimeout(3000);

      const probe = await probeContentScript(worker);
      record("the page is recognised as Bilibili", probe?.adapter === "bilibili",
        `adapter=${probe?.adapter}`);
      record("the ids of the video reach the content script",
        !!probe?.ids?.aid && !!probe?.ids?.cid,
        `aid=${probe?.ids?.aid} cid=${probe?.ids?.cid} published=${probe?.published}`);
      // The panel's own button is part of the YouTube player's controls,
      // so on this site there has to be another way in.
      record("there is a way to open the panel on this site",
        !!probe?.floatingButton && probe.floatingButton.width > 0,
        probe?.floatingButton
          ? `floating button ${probe.floatingButton.width}x${probe.floatingButton.height}`
          : "no floating button, and the player's own button is not here either");
      await page.close();
    }

    // --- The video without subtitles ----------------------------------
    console.log();
    console.log(`--- ${VIDEO_WITHOUT_SUBTITLES} (no subtitles at all) ---`);
    {
      const page = await context.newPage();
      await page.goto(`https://www.bilibili.com/video/${VIDEO_WITHOUT_SUBTITLES}/`, {
        waitUntil: "domcontentloaded", timeout: args.timeout,
      });
      await page.waitForTimeout(3000);

      const started = Date.now();
      await page.evaluate(() => {
        document.querySelector("[data-lumeo-toggle-session]")?.click();
      });

      let panelAt = null;
      let panelText = "";
      for (let i = 0; i < 250; i += 1) {
        const state = await page.evaluate(() => {
          const choice = document.querySelector(".ec-choice");
          return choice ? (choice.innerText || "").replace(/\s+/g, " ") : null;
        });
        if (state) { panelAt = Date.now() - started; panelText = state; break; }
        await page.waitForTimeout(100);
      }

      if (!cookies.length) {
        skip("a video without subtitles offers the standard dub", "not signed in to Bilibili");
      } else {
        record("a video without subtitles offers the standard dub",
          !!panelAt && /标准配音/.test(panelText),
          panelAt ? `after ${panelAt}ms: ${panelText.slice(0, 70)}` : "no choice panel appeared");
        record("the panel says the video has no subtitle track",
          !!panelAt && /没有字幕轨/.test(panelText),
          panelAt ? panelText.slice(0, 60) : "");
        // The point of the early exit: the panel appears straight away
        // rather than after the old nine second wait. The limit is well
        // under that, with room for a slow answer from the player API.
        record("the choice appears without waiting for the timeout",
          !!panelAt && panelAt < 7000,
          panelAt ? `${panelAt}ms` : "no panel");
      }
      await page.close();
    }

    // --- The video with subtitles -------------------------------------
    console.log();
    console.log(`--- ${VIDEO_WITH_SUBTITLES} (has Bilibili subtitles) ---`);
    {
      const page = await context.newPage();
      await page.goto(`https://www.bilibili.com/video/${VIDEO_WITH_SUBTITLES}/`, {
        waitUntil: "domcontentloaded", timeout: args.timeout,
      });
      await page.waitForTimeout(3000);

      const started = Date.now();
      await page.evaluate(() => {
        document.querySelector("[data-lumeo-toggle-session]")?.click();
      });

      let state = "";
      let at = null;
      for (let i = 0; i < 400; i += 1) {
        state = await page.evaluate(() => {
          const root = document.querySelector(".ec-root");
          return (root?.innerText || "").replace(/\s+/g, " ");
        });
        if (/翻译中|正在翻译字幕|停止翻译|原生字幕/.test(state)) { at = Date.now() - started; break; }
        await page.waitForTimeout(100);
      }

      if (!cookies.length) {
        skip("the subtitles of a video are read", "not signed in to Bilibili");
      } else {
        // The player API is answered by more than one backend and they do
        // not all carry the track, so the read is asked more than once.
        // The check waits for it rather than expecting the first answer.
        record("the subtitles of a video are read",
          !!at && /正在翻译字幕|停止翻译|原生字幕/.test(state),
          at ? `after ${at}ms: ${state.slice(0, 90)}` : `state: ${state.slice(0, 90)}`);
        record("the message names the platform, not YouTube",
          !/YouTube/.test(state),
          state.slice(0, 80));
      }
      await page.close();
    }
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
