// Can the browser resample the audio on the way to the recorder?
//
// The recording the extension sends is the video's own audio track:
// forty eight kilohertz, two channels. The recogniser works at sixteen
// kilohertz, one channel, so six times more than it needs goes across the
// link, and the link charges for every byte.
//
// The recorder's own bit rate cannot be lowered, and the recorder ignores
// the track's rate and channel count. So the only place left is between
// the track and the recorder: run the audio through an audio node and see
// whether the track that comes out the other side is smaller.
//
// This tries three ways of doing that and reports what each one produced.

import { chromium } from "playwright";
import fs from "node:fs";

const GATEWAY = process.env.GATEWAY_URL || "https://voice.lingzixv.site/v1";
const TOKEN = process.env.GATEWAY_TOKEN || "";
const SAMPLE = process.env.SAMPLE_WAV || "D:\\project\\FORai\\build\\clip5s.wav";
const OUT_DIR = process.env.OUT_DIR || "D:\\project\\FORai\\build\\resample";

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
    const result = { errors: [], variants: [], notes: [] };

    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const audioBuf = await ctx.decodeAudioData(bytes.buffer.slice(0));

    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus" : "";

    async function record(stream, label) {
      const rec = new MediaRecorder(stream, { mimeType: mime });
      const parts = [];
      rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      const stopped = new Promise((r) => { rec.onstop = r; });
      rec.start();
      await new Promise((r) => setTimeout(r, 5200));
      rec.stop();
      await stopped;
      const blob = new Blob(parts, { type: mime || "audio/webm" });
      return blob;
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
        return { status: "FETCH FAILED: " + err.message, ms: 0, text: "" };
      }
    }

    // The plain case: the source straight into the recorder.
    {
      const dest = ctx.createMediaStreamDestination();
      const source = ctx.createBufferSource();
      source.buffer = audioBuf;
      source.connect(dest);
      source.start();
      const blob = await record(dest.stream, "plain");
      const answer = await ask(blob);
      result.asIs = { size: blob.size, status: answer.status, ms: answer.ms, text: answer.text };
    }

    // The first idea: run the track through a source node and a
    // destination node that runs at a lower rate, and see what comes out.
    for (const rate of [16000, 24000]) {
      try {
        const small = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: rate });
        const src = small.createMediaStreamSource(ctx.createMediaStreamDestination().stream);
        // The source is the plain destination's stream, so the audio is
        // the same audio; the small context is what does the converting.
        const dest = small.createMediaStreamDestination();
        const source = small.createBufferSource();
        source.buffer = audioBuf;
        source.connect(dest);
        source.start();
        const track = dest.stream.getAudioTracks()[0];
        const settings = track.getSettings ? track.getSettings() : {};
        const blob = await record(dest.stream, "resample" + rate);
        const answer = await ask(blob);
        result.variants.push({
          way: "a context at " + (rate / 1000) + " kHz",
          size: blob.size, status: answer.status, ms: answer.ms, text: answer.text,
          trackSettings: JSON.stringify(settings),
        });
      } catch (err) {
        result.errors.push(rate + ": " + String(err));
      }
    }

    // The second idea: take the video's own track and pass it through a
    // source and a destination node inside one context that runs at the
    // lower rate.
    for (const rate of [16000, 24000]) {
      try {
        const plainDest = ctx.createMediaStreamDestination();
        const source = ctx.createBufferSource();
        source.buffer = audioBuf;
        source.connect(plainDest);
        source.start();
        await new Promise((r) => setTimeout(r, 50));

        const small = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: rate });
        const srcNode = small.createMediaStreamSource(plainDest.stream);
        const destNode = small.createMediaStreamDestination();
        srcNode.connect(destNode);
        const track = destNode.stream.getAudioTracks()[0];
        const settings = track.getSettings ? track.getSettings() : {};
        const blob = await record(destNode.stream, "stream" + rate);
        const answer = await ask(blob);
        result.variants.push({
          way: "the track through a " + (rate / 1000) + " kHz context",
          size: blob.size, status: answer.status, ms: answer.ms, text: answer.text,
          trackSettings: JSON.stringify(settings),
        });
      } catch (err) {
        result.errors.push("stream " + rate + ": " + String(err));
      }
    }
    return result;
  }, { wavB64, gateway: GATEWAY, token: TOKEN });

  await browser.close();

  console.log("  %-34s %9s %8s %8s  %s", ["what was recorded", "size", "status", "ms", "what the gateway made of it"]);
  console.log("  " + "-".repeat(96));
  console.log("  %-34s %8d B %8s %7dms  %r", "the track, straight through", out.asIs.size, out.asIs.status, out.asIs.ms, out.asIs.text.slice(0, 32));
  for (const v of out.variants || []) {
    console.log("  %-34s %8d B %8s %7dms  %r", v.way, v.size, v.status, v.ms, v.text.slice(0, 32));
    console.log("       the track says: %s", v.trackSettings);
  }
  if (out.errors.length) console.log("  errors:", out.errors);
  console.log();
  console.log(JSON.stringify({
    ok: out.asIs.status === 200,
    defaultBytes: out.asIs.size,
    variants: (out.variants || []).map((v) => ({
      way: v.way, bytes: v.size,
      ratio: v.size ? +(out.asIs.size / v.size).toFixed(2) : 0,
      sameText: v.text.trim() === out.asIs.text.trim(),
    })),
  }));
}

main().catch((err) => { console.error(err); process.exit(1); });
