// Start a second recorder only for the last second of the chunk.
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
await p.click("body");
const r = await p.evaluate(async () => {
  const video = document.querySelector("video");
  video.currentTime = 20; video.volume = 1;
  try { await video.play(); } catch {}
  await new Promise(r => setTimeout(r, 1500));
  const stream = video.captureStream();
  const ac = new AudioContext({ sampleRate: 16000 });
  const node = ac.createMediaStreamSource(stream);
  const main = ac.createMediaStreamDestination();
  const tail = ac.createMediaStreamDestination();
  node.connect(main); node.connect(tail);
  await new Promise(r => setTimeout(r, 500));

  const mainRec = new MediaRecorder(main.stream, { mimeType: "audio/webm", audioBitsPerSecond: 24000 });
  const mainChunks = [];
  mainRec.ondataavailable = (e) => { if (e.data.size) mainChunks.push(e.data); };
  mainRec.start();

  // The tail recorder starts one second before the chunk ends.
  const tailRec = new MediaRecorder(tail.stream, { mimeType: "audio/webm", audioBitsPerSecond: 24000 });
  const tailChunks = [];
  tailRec.ondataavailable = (e) => { if (e.data.size) tailChunks.push(e.data); };
  await new Promise(r => setTimeout(r, 5000));
  tailRec.start();
  await new Promise(r => setTimeout(r, 1200));
  tailRec.stop();
  mainRec.stop();
  await new Promise(r => setTimeout(r, 600));
  return {
    主块字节: mainChunks.reduce((n, c) => n + c.size, 0),
    尾巴字节: tailChunks.reduce((n, c) => n + c.size, 0),
    尾巴块数: tailChunks.length,
  };
});
console.log(JSON.stringify(r, null, 1));
await ctx.close();
