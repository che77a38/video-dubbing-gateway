import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const EXT = "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome";
const USER_DIR = path.join(os.homedir(), "Library/Application Support/Google/Chrome/Default");
const cred = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".agent-reach/sessions/bili-cli/.bilibili-cli/credential.json"), "utf8"));
const ctx = await chromium.launchPersistentContext(USER_DIR, {
  headless: false,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--autoplay-policy=no-user-gesture-required"],
});
await ctx.addCookies([{ name: "SESSDATA", value: cred.sessdata, domain: ".bilibili.com", path: "/", secure: true, httpOnly: true }]);
const p = await ctx.newPage();
await p.goto("https://www.bilibili.com/video/BV18iyjzZEV8/", { waitUntil: "domcontentloaded", timeout: 60000 });
await p.waitForTimeout(5000);
await p.click("body");   // a gesture, so the recorder is allowed to start
const r = await p.evaluate(async () => {
  const video = document.querySelector("video");
  video.currentTime = 20; video.volume = 1;
  try { await video.play(); } catch {}
  await new Promise(r => setTimeout(r, 1500));
  const stream = video.captureStream();
  const out = {};
  const record = async (source, label, rate) => {
    try {
      const opts = { mimeType: "audio/webm" };
      if (rate) opts.audioBitsPerSecond = rate;
      const rec = new MediaRecorder(source, opts);
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.start();
      await new Promise(r => setTimeout(r, 8000));
      rec.stop();
      await new Promise(r => setTimeout(r, 400));
      out[label] = chunks.reduce((n, c) => n + c.size, 0);
    } catch (e) { out[label] = "失败:" + e.name; }
  };
  // The track as it is, with a bit rate asked for, and without one.
  await record(stream, "原样_无码率");
  await record(stream, "原样_24k", 24000);
  await record(stream, "原样_128k", 128000);
  const ac = new AudioContext({ sampleRate: 16000 });
  const node = ac.createMediaStreamSource(stream);
  const dest = ac.createMediaStreamDestination();
  node.connect(dest);
  await new Promise(r => setTimeout(r, 600));
  for (const rate of [16000, 24000, 32000, 64000]) {
    await record(dest.stream, "16kctx_" + (rate / 1000) + "k", rate);
  }
  return out;
});
console.log(JSON.stringify(r, null, 1));
await ctx.close();
