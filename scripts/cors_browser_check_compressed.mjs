// Does recording through an audio context, at the rate the recogniser wants
// and at the bit rate the link can carry, make the file small enough?
//
// The recording the extension sends is the video's own audio track. The
// recorder writes that at its own fixed rate, which gives a file several
// times larger than the recogniser needs. On a slow link every byte is
// paid for.
//
// The way out is to run the track through an audio context first: the
// recorder then honours the bit rate it is given, because the stream it
// is handed has been through a context.
//
// This measures the size of each recording and asks the gateway what it
// makes of it, so the size and the answer are measured together.

import { chromium } from "playwright";
import fs from "node:fs";

const GATEWAY = process.env.GATEWAY_URL || "https://voice.lingzixv.site/v1";
const TOKEN = process.env.GATEWAY_TOKEN || "";
const SAMPLE = process.env.SAMPLE_WAV || "D:\\project\\FORai\\build\\clip5s.wav";
const OUT_DIR = process.env.OUT_DIR || "D:\\project\\FORai\\build\\compressed";

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  await page.goto("https://www.bilibili.com/", { waitUntil: "domcontentloaded" });

  const wav = fs.readFileSync(SAMPLE);
  const wavB64 = wav.toString("base64");

  const out = await page.evaluate(async ({ wavB64, gateway, token }) => {
    const bytes = Uint8Array.from(atob(wavB64), (c) => c.charCodeAt(0));
    const result = { errors: [], variants: [] };
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const audioBuf = await ctx.decodeAudioData(bytes.buffer.slice(0));

    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus" : "";

    // The track as the video gives it.
    const plain = ctx.createMediaStreamDestination();
    const source = ctx.createBufferSource();
    source.buffer = audioBuf;
    source.connect(plain);
    source.start();

    async function record(stream, bitRate) {
      const options = { mimeType: mime };
      if (bitRate) options.audioBitsPerSecond = bitRate;
      const rec = new MediaRecorder(stream, options);
      const parts = [];
      rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      const stopped = new Promise((r) => { rec.onstop = r; });
      rec.start();
      await new Promise((r) => setTimeout(r, 5200));
      rec.stop();
      await stopped;
      return new Blob(parts, { type: mime || "audio/webm" });
    }

    async function ask(blob) {
      const form = new FormData();
      form.append("file", blob, "chunk.webm");
      form.append("model", "whisper-v3-turbo");
      form.append("response_format", "json");
      const started = performance.now();
      try {
        const resp = await fetch(gateway + "/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: "Bearer " + token },
          body: form,
        });
        const ms = Math.round(performance.now() - started);
        let text = "";
        try { text = (await resp.json()).text || ""; } catch {}
        return { status: resp.status, ms, text };
      } catch (err) {
        return { status: "FETCH FAILED", ms: 0, text: "" };
      }
    }

    // The plain case: its own source, so the track is not read twice.
    {
      const own = ctx.createMediaStreamDestination();
      const ownSource = ctx.createBufferSource();
      ownSource.buffer = audioBuf;
      ownSource.connect(own);
      ownSource.start();
      await new Promise((r) => setTimeout(r, 200));
      const blob = await record(own.stream, 0);
      const answer = await ask(blob);
      result.asIs = { size: blob.size, status: answer.status, ms: answer.ms, text: answer.text };
    }

    // The same track, but through a context of its own, and then recorded
    // at the bit rate the link can carry.
    for (const [rate, bitRate] of [[16000, 24000], [16000, 32000], [16000, 16000], [24000, 24000]]) {
      try {
        const small = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: rate });
        const own = ctx.createMediaStreamDestination();
        const ownSource = ctx.createBufferSource();
        ownSource.buffer = audioBuf;
        ownSource.connect(own);
        ownSource.start();
        await new Promise((r) => setTimeout(r, 200));
        const src = small.createMediaStreamSource(own.stream);
        const dest = small.createMediaStreamDestination();
        src.connect(dest);
        const track = dest.stream.getAudioTracks()[0];
        const settings = track.getSettings ? track.getSettings() : {};
        const blob = await record(dest.stream, bitRate);
        const answer = await ask(blob);
        result.variants.push({
          rate, bitRate, size: blob.size, status: answer.status, ms: answer.ms, text: answer.text,
          track: JSON.stringify(settings),
        });
      } catch (err) {
        result.errors.push(rate + "/" + bitRate + ": " + String(err));
      }
    }
    return result;
  }, { wavB64, gateway: GATEWAY, token: TOKEN });

  await browser.close();

  console.log("  %-28s %9s %8s %8s  %s", ["what was sent", "size", "status", "ms", "what the gateway made of it"]);
  console.log("  " + "-".repeat(96));
  console.log("  %-28s %8d B %8s %7dms  %r", "the track, as it is", out.asIs.size, out.asIs.status, out.asIs.ms, out.asIs.text.slice(0, 34));
  for (const v of out.variants || []) {
    console.log("  %-28s %8d B %8s %7dms  %r",
      v.rate / 1000 + "k ctx at " + v.bitRate / 1000 + "k", v.size, v.status, v.ms, v.text.slice(0, 34));
  }
  if (out.errors.length) console.log("  errors:", out.errors);
  console.log();
  console.log(JSON.stringify({
    ok: out.asIs.status === 200,
    defaultBytes: out.asIs.size,
    variants: (out.variants || []).map((v) => ({
      rate: v.rate, bitRate: v.bitRate, bytes: v.size,
      ratio: v.size ? +(out.asIs.size / v.size).toFixed(2) : 0,
      sameText: v.text.trim() === out.asIs.text.trim(),
    })),
  }));
}

main().catch((err) => { console.error(err); process.exit(1); });
