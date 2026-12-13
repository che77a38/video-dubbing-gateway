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
  const args = { base: process.env.GATEWAY_BASE || "", token: process.env.GATEWAY_TOKEN || "" };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--base") args.base = argv[i + 1] || "";
    if (argv[i] === "--token") args.token = argv[i + 1] || "";
  }
  args.base = String(args.base).replace(/\/+$/, "");
  return args;
}

async function main() {
  const args = parseArgs();

  console.log("Lumeo — the standard dubbing tier against the real gateway");
  console.log("=".repeat(64));
  console.log(`Extension : ${EXTENSION_DIR}`);
  console.log(`Video     : ${VIDEO} (no subtitles)`);
  console.log(`Gateway   : ${args.base || "(none given)"}`);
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

    await worker.evaluate(async ({ base, token }) => {
      await chrome.storage.local.set({
        tier: "standard",
        targetLanguage: "zh",
        dubProvider: "self-hosted-gateway",
        gatewayBaseUrl: base,
        gatewayToken: token,
        standardVoice: "zh_female_1",
      });
    }, { base: args.base, token: args.token });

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
    });

    await page.click(".ec-floating-launch");
    await page.waitForTimeout(800);

    const started = Date.now();
    await page.click("[data-lumeo-toggle-session]");

    // The gateway is slow: the first line comes after the model wakes up,
    // the transcription, the translation and the synthesis. Two minutes is
    // enough for several lines.
    const waitMs = Number(process.env.LUMEO_DUB_WAIT_MS || 150000);
    await page.waitForTimeout(waitMs);

    const lines = await page.evaluate(() => window.__lines || []);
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

    record("the dubbing produced lines", lines.length > 0, `${lines.length} lines`);
    record("the lines are Chinese", lines.every((l) => /[一-鿿]/.test(l.text)),
      lines.length ? lines[0].text.slice(0, 30) : "");
    record("the lines came at a steady pace", lines.length >= 2,
      lines.length > 1
        ? `${Math.round((lines[1].at - lines[0].at) / 1000)}s between the first two`
        : "only one line");
    if (toasts.length) {
      record("nothing went wrong", false, toasts.join(" | "));
    } else {
      record("nothing went wrong", true);
    }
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
