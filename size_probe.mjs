// Does the bit rate change how big the file is, when the audio is hard to
// compress?
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const cred = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".agent-reach/sessions/bili-cli/.bilibili-cli/credential.json"), "utf8"));
const b = await chromium.launch({ headless: true, args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
const ctx = await b.newContext();
await ctx.addCookies([{ name: "SESSDATA", value: cred.sessdata, domain: ".bilibili.com", path: "/", secure: true, httpOnly: true }]);
const p = await ctx.newPage();
await p.goto("https://www.bilibili.com/video/BV18iyjzZEV8/", { waitUntil: "domcontentloaded", timeout: 60000 });
await p.waitForTimeout(5000);
const r = await p.evaluate(async () => {
  const video = document.querySelector("video");
  video.currentTime = 20; video.volume = 1;
  try { await video.play(); } catch {}
  await new Promise(r => setTimeout(r, 1500));
  const stream = video.captureStream();
  const out = {};
  const record = async (source, label) => {
    try {
      const rec = new MediaRecorder(source, { mimeType: "audio/webm" });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.start();
      await new Promise(r => setTimeout(r, 8000));
      rec.stop();
      await new Promise(r => setTimeout(r, 400));
      out[label] = chunks.reduce((n, c) => n + c.size, 0);
    } catch (e) { out[label] = "失败:" + e.name; }
  };
  await record(stream, "原样_128k");
  const ac = new AudioContext({ sampleRate: 16000 });
  const node = ac.createMediaStreamSource(stream);
  const dest = ac.createMediaStreamDestination();
  node.connect(dest);
  await new Promise(r => setTimeout(r, 500));
  for (const rate of [16000, 24000, 32000, 64000, 128000]) {
    await record(dest.stream, "16kctx_" + (rate / 1000) + "k");
  }
  return out;
});
console.log(JSON.stringify(r, null, 1));
await b.close();
