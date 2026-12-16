// Export the dubbed lines so that they can be listened to.
//
// Every line that was spoken is written down as it is spoken: the text,
// the time it was given, how long it took, and whether the line before
// it was still speaking when this one came.
//
// The sound of each line is kept as it comes back from the speech
// service, and written out as a file here: one file per line, named
// after the line and the time it was meant for.
//
//   node scripts/export_dub_audio.mjs --out ./dub-audio
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWithFreshExtension } from "./reload_extension.mjs";

const VIDEO = process.env.LUMEO_VIDEO || "BV18iyjzZEV8";   // No subtitles: it has to be dubbed.
const GATEWAY = process.env.GATEWAY_BASE || "https://voice.lingzixv.site/v1";
const TOKEN = process.env.GATEWAY_TOKEN || "";
const WAIT_MS = Number(process.env.LUMEO_DUB_WAIT_MS) || 90000;
// Where the extension lives on this machine.
//
// The path is not written here: it is one machine's path, and a script
// that carries it fails on every other machine in a way that looks like
// the extension is missing.
const EXTENSION_DIR = process.env.LUMEO_EXTENSION_DIR || "";
if (!EXTENSION_DIR) {
  console.error(
    "The extension's folder is not known. Set LUMEO_EXTENSION_DIR to the folder"
    + " that holds manifest.json, for example:"
  );
  console.error("  LUMEO_EXTENSION_DIR=~/path/to/chrome node scripts/export_dub_audio.mjs --out ./out");
  process.exit(2);
}
// The export never touches the browser the owner uses. See the note in
// scripts/bilibili_real_dub_test.mjs for what happens when the profile
// folder is handed to a browser as if it were the whole data folder.
//
// The browser the owner uses is never opened. The folder where the
// owner's browser keeps its things is not named here either, because a
// script that names it will sooner or later be given it, and the
// browser will build a fresh set of settings over the top of it.
//
// There is a check that says so: scripts/check_owner_is_left_alone.py
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "lumeo-dub-"));

function parseArgs() {
  const args = { out: "./dub-audio" };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") args.out = argv[i + 1] || args.out;
  }
  return args;
}

// The account is signed in the same way the acceptance signs in.
function readBilibiliCookies() {
  const file = path.join(
    os.homedir(),
    ".agent-reach", "sessions", "bili-cli", ".bilibili-cli", "credential.json",
  );
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const sessdata = raw.sessdata || raw.SESSDATA;
    if (!sessdata) return [];
    return [{ name: "SESSDATA", value: sessdata, domain: ".bilibili.com", path: "/" }];
  } catch {
    return [];
  }
}

// Run something in the content script's own world and give back what it
// returns. The content script does not live in the page's world, so the
// page cannot see the session.
async function inContentWorld(worker, fn) {
  const tabId = await worker.evaluate(async () => {
    const all = await chrome.tabs.query({});
    const found = all.find((t) => String(t.url || "").includes("bilibili"));
    return found ? found.id : null;
  });
  if (!tabId) return null;
  const out = await worker.evaluate(async ({ id, body }) => {
    const res = await chrome.scripting.executeScript({
      target: { tabId: id },
      world: "ISOLATED",
      func: eval(`(${body})`),
    });
    return res[0]?.result ?? null;
  }, { id: tabId, body: fn.toString() });
  return out;
}

const args = parseArgs();

console.log("Lumeo - export the dubbed lines so they can be listened to");
console.log("=".repeat(64));
console.log(`Video   : ${VIDEO}`);
console.log(`Gateway : ${GATEWAY}`);
console.log(`Output  : ${path.resolve(args.out)}`);
console.log();

const context = await startWithFreshExtension(PROFILE, EXTENSION_DIR, {
  contextOptions: { headless: false, viewport: { width: 1440, height: 900 }, locale: "zh-CN" },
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
  }, { base: GATEWAY, token: TOKEN });

  const page = await context.newPage();
  await page.goto(`https://www.bilibili.com/video/${VIDEO}/`, {
    waitUntil: "domcontentloaded", timeout: 60000,
  });
  await page.waitForTimeout(4000);

  await page.evaluate(async () => {
    const video = document.querySelector("video");
    if (!video) return;
    video.currentTime = 10;
    try { await video.play(); } catch {}
  });
  await page.waitForTimeout(1000);

  // The sound of every line is kept from before the dubbing starts. The
  // pipeline runs in the content script's own world, so the list is made
  // there.
  const set = await inContentWorld(worker, () => {
    window.__lumeoKeptAudio = [];
    return { 已设: Array.isArray(window.__lumeoKeptAudio) };
  });
  console.log("   保留列表:", JSON.stringify(set));

  console.log("Letting it dub...");
  await page.click(".ec-floating-launch");
  await page.waitForTimeout(800);
  await page.click("[data-lumeo-toggle-session]");
  await page.waitForTimeout(WAIT_MS);

  const lines = await inContentWorld(worker, () => {
    const session = window.LumeoSessionManager?.getSession?.();
    const kept = window.__lumeoKeptAudio || [];
    const diag = {
      有列表: Array.isArray(window.__lumeoKeptAudio),
      长度: kept.length,
      会话: !!session,
      管线诊断: window.__lumeoKeepDiag || null,
      键: Object.keys(window).filter((k) => /lumeo/i.test(k)),
    };
    const timeline = session?.dubTimeline || [];
    return kept.map((line, index) => ({
      index,
      text: String(line.text || ""),
      sourceText: String(line.sourceText || ""),
      slotStartMs: Number(line.slotStartMs) || 0,
      slotEndMs: Number(line.slotEndMs) || 0,
      contentType: String(line.contentType || ""),
      bytes: Array.from(new Uint8Array(line.bytes || [])),
      timing: timeline[index] || null,
    }));
  }) || [];
  console.log(`${lines.length} lines`);
  if (!lines.length) {
    console.log("Nothing was spoken. The lines may not have been kept.");
    await context.close();
    process.exit(1);
  }

  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const index = [];
  for (const line of lines) {
    const number = String(line.index + 1).padStart(2, "0");
    const start = (line.slotStartMs / 1000).toFixed(3);
    const end = (line.slotEndMs / 1000).toFixed(3);
    // The format is taken from the bytes and not from what the server
    // said: the gateway calls a stream of Opus an mp3.
    const bytes = Buffer.from(line.bytes);
    let ext = "bin";
    if (bytes.slice(0, 4).toString("latin1") === "OggS") ext = "opus";
    else if (bytes.slice(0, 4).toString("latin1") === "RIFF") ext = "wav";
    else if (bytes.slice(0, 3).toString("latin1") === "ID3" || bytes[0] === 0xff) ext = "mp3";
    else if (bytes.slice(0, 4).toString("latin1") === "fLaC") ext = "flac";
    const name = `${number}_${String(line.slotStartMs).padStart(7, "0")}`
      + `-${String(line.slotEndMs).padStart(7, "0")}.${ext}`;
    fs.writeFileSync(path.join(outDir, name), Buffer.from(line.bytes));

    const timing = line.timing;
    const notes = [];
    if (timing) {
      if (timing.slotSeconds > 0 && timing.spokenSeconds > timing.slotSeconds + 0.15) {
        notes.push(`overran by ${(timing.spokenSeconds - timing.slotSeconds).toFixed(2)}s`);
      }
      if (timing.startedLateBy > 0.6) notes.push(`started ${timing.startedLateBy.toFixed(1)}s late`);
      if (timing.fadedOut) notes.push("was cut off");
      if (timing.speed !== 1) notes.push(`said at ${timing.speed}x`);
    }
    index.push(
      `${number} | ${start}-${end}`
      + ` | ${timing ? `${timing.spokenSeconds}s of ${timing.slotSeconds}s` : "?"}`
      + ` | ${line.text}`
      + (notes.length ? ` | ${notes.join(", ")}` : "")
      // The words of the recording, so that what was said twice can be
      // seen. The translation is what is spoken, and the translation of
      // the repeated words is not the same text twice.
      + ` | ${String(line.sourceText || "").replace(/\s+/g, " ").trim()}`,
    );
    console.log(`  ${name}  ${line.text.slice(0, 36)}`);
  }

  fs.writeFileSync(path.join(outDir, "index.txt"), `${index.join("\n")}\n`, "utf8");
  console.log();
  console.log(`Written to ${outDir}`);
  console.log(`  ${lines.length} files and index.txt`);
  console.log();
  // How much of the recording is said twice.
  //
  // Every chunk carries the tail of the one before it, and the gateway
  // cuts that tail off at the boundary, so the words that were said
  // twice are not in the answer twice. The number of chunks that still
  // share a piece of text is what says whether the cache is of use on a
  // first hearing.
  let repeated = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const before = String(lines[i - 1].sourceText || "");
    const now = String(lines[i].sourceText || "");
    if (!before || !now) continue;
    // The longest tail of the earlier chunk that is in this one.
    let tail = "";
    for (let cut = Math.min(before.length, now.length); cut > 0; cut -= 1) {
      if (before.slice(before.length - cut) === now.slice(0, cut)) {
        tail = before.slice(before.length - cut);
        break;
      }
    }
    if (tail) repeated += 1;
  }
  if (lines.length > 1) {
    console.log();
    console.log(
      `  ${repeated} of ${lines.length - 1} chunks share a piece of text with the one`
      + ` before, so ${repeated} of them can come from the cache.`,
    );
  }

  console.log();
  console.log("To check them without an ear:");
  console.log(`  python scripts/check_dub_audio.py ${outDir}`);
  console.log("To check the characters:");
  console.log(`  python scripts/check_simplified.py --file ${path.join(outDir, "index.txt")}`);
  console.log("To check that the voice said the words it was given:");
  console.log("  python scripts/check_speech_says_it_right.py");
} finally {
  await context.close();
}
