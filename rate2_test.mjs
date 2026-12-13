// Can the bitrate be set on a resampled output?
import { chromium } from "playwright";
const b = await chromium.launch({ headless: true, args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
const p = await b.newPage();
await p.goto("https://www.bilibili.com/").catch(()=>{});
const r = await p.evaluate(async () => {
  const out = {};
  const osc = (ac) => { const o = ac.createOscillator(); o.frequency.value = 440; o.start(); return o; };
  // A 16 kHz context output.
  const ac = new AudioContext({ sampleRate: 16000 });
  const o = osc(ac);
  const src = ac.createMediaStreamDestination();
  o.connect(src);
  await new Promise(r => setTimeout(r, 200));
  const node = ac.createMediaStreamSource(src.stream);
  const dest = ac.createMediaStreamDestination();
  node.connect(dest);
  await new Promise(r => setTimeout(r, 300));
  out.轨设置 = dest.stream.getAudioTracks()[0].getSettings();

  for (const rate of [undefined, 24000, 32000]) {
    const label = rate ? rate + "bps" : "默认";
    try {
      const opts = { mimeType: "audio/webm" };
      if (rate) opts.audioBitsPerSecond = rate;
      const rec = new MediaRecorder(dest.stream, opts);
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.start();
      await new Promise(r => setTimeout(r, 5000));
      rec.stop();
      await new Promise(r => setTimeout(r, 400));
      out[label] = chunks.reduce((n, c) => n + c.size, 0);
    } catch (e) { out[label] = "失败: " + e.name; }
  }
  o.stop();
  return out;
});
console.log(JSON.stringify(r, null, 1));
await b.close();
