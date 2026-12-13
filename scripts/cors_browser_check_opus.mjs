// Does the pipeline get its answer sooner when the audio travels in its
// recorded form?
//
// The recorder makes Opus in a WebM container. The pipeline used to decode
// that into a WAV before sending it, which is ten times the bytes for the
// same audio, and a slow link charges for every byte.
//
// This drives the real page code path in a real browser: it records from a
// media stream, sends the recorded blob and the decoded WAV to the gateway
// through the tunnel, and reports what each one costs and what the
// gateway heard.

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const GATEWAY = process.env.GATEWAY_URL || "https://voice.lingzixv.site/v1";
const LOCAL = process.env.LOCAL_URL || "http://192.168.31.188:8000/v1";
const TOKEN = process.env.GATEWAY_TOKEN || "";
const SAMPLE = process.env.SAMPLE_WAV || "D:\\project\\FORai\\build\\clip5s.wav";

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream"],
  });
  const context = await browser.newContext({
    permissions: ["microphone"],
  });
  const page = await context.newPage();

  const wav = fs.readFileSync(SAMPLE);
  const wavB64 = wav.toString("base64");

  const out = await page.evaluate(async ({ wavB64, tunnel, local, token }) => {
    const bytes = Uint8Array.from(atob(wavB64), (c) => c.charCodeAt(0));
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const audioBuf = await ctx.decodeAudioData(bytes.buffer.slice(0));

    const result = { errors: [] };

    // The recorder's own output: Opus in WebM. This is what the browser
    // gives when it records, and what the pipeline can now send as it is.
    const stream = ctx.createMediaStreamDestination();
    const source = ctx.createBufferSource();
    source.buffer = audioBuf;
    source.connect(stream);
    source.start();

    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus" : "";
    const recorder = new MediaRecorder(stream.stream, mime ? { mimeType: mime } : {});
    const parts = [];
    recorder.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    await new Promise((r) => setTimeout(r, 300));
    recorder.stop();
    await stopped;
    const recorded = new Blob(parts, { type: mime || "audio/webm" });

    // And the WAV the pipeline used to build.
    const mono = (() => {
      const srcRate = audioBuf.sampleRate;
      const ch = audioBuf.numberOfChannels;
      const len = audioBuf.length;
      let m;
      if (ch === 1) {
        m = audioBuf.getChannelData(0);
      } else {
        m = new Float32Array(len);
        for (let c = 0; c < ch; c += 1) {
          const d = audioBuf.getChannelData(c);
          for (let i = 0; i < len; i += 1) m[i] += d[i];
        }
        for (let i = 0; i < len; i += 1) m[i] /= ch;
      }
      if (srcRate === 16000) return m;
      const ratio = srcRate / 16000;
      const outLen = Math.floor(len / ratio);
      const o = new Float32Array(outLen);
      for (let i = 0; i < outLen; i += 1) {
        const s = i * ratio;
        const i0 = Math.floor(s);
        const i1 = Math.min(i0 + 1, len - 1);
        const f = s - i0;
        o[i] = m[i0] * (1 - f) + m[i1] * f;
      }
      return o;
    })();
    const dataSize = mono.length * 2;
    const wavBuf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(wavBuf);
    let p = 0;
    const wstr = (s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(p++, s.charCodeAt(i)); };
    const w32 = (n) => { view.setUint32(p, n, true); p += 4; };
    const w16 = (n) => { view.setUint16(p, n, true); p += 2; };
    wstr("RIFF"); w32(36 + dataSize); wstr("WAVE");
    wstr("fmt "); w32(16); w16(1); w16(1); w32(16000);
    w32(32000); w16(2); w16(16);
    wstr("data"); w32(dataSize);
    for (let i = 0; i < mono.length; i += 1) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      p += 2;
    }

    async function send(base, blob, name) {
      const form = new FormData();
      form.append("file", blob, name);
      form.append("model", "whisper-v3-turbo");
      form.append("response_format", "json");
      const started = performance.now();
      try {
        const resp = await fetch(base + "/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: "Bearer " + token },
          body: form,
        });
        const ms = performance.now() - started;
        let text = "";
        try { text = (await resp.json()).text || ""; } catch {}
        return { status: resp.status, ms: Math.round(ms), text };
      } catch (err) {
        return { status: String(err.name || "error"), ms: Math.round(performance.now() - started), text: "" };
      }
    }

    result.recordedBytes = recorded.size;
    result.recordedType = recorded.type;
    result.wavBytes = wavBuf.byteLength;

    result.tunnelRecorded = await send(tunnel, recorded, "chunk.webm");
    result.tunnelWav = await send(tunnel, new Blob([wavBuf], { type: "audio/wav" }), "chunk.wav");
    result.localRecorded = await send(local, recorded, "chunk.webm");

    return result;
  }, { wavB64, tunnel: GATEWAY, local: LOCAL, token: TOKEN });

  await browser.close();

  console.log("recorded as :", out.recordedType, out.recordedBytes, "bytes");
  console.log("as wav      :", out.wavBytes, "bytes");
  console.log("");
  console.log("  tunnel, recorded form :", out.tunnelRecorded.status, out.tunnelRecorded.ms + "ms");
  console.log("     heard:", JSON.stringify((out.tunnelRecorded.text || "").slice(0, 70)));
  console.log("  tunnel, wav           :", out.tunnelWav.status, out.tunnelWav.ms + "ms");
  console.log("     heard:", JSON.stringify((out.tunnelWav.text || "").slice(0, 70)));
  console.log("  local, recorded form  :", out.localRecorded.status, out.localRecorded.ms + "ms");
  console.log("");
  console.log(JSON.stringify({
    ok: out.tunnelRecorded.status === 200 && out.tunnelWav.status === 200,
    recordedBytes: out.recordedBytes,
    wavBytes: out.wavBytes,
    ratio: +(out.wavBytes / Math.max(out.recordedBytes, 1)).toFixed(1),
    tunnelRecordedMs: out.tunnelRecorded.ms,
    tunnelWavMs: out.tunnelWav.ms,
    speedup: +(out.tunnelWav.ms / Math.max(out.tunnelRecorded.ms, 1)).toFixed(1),
    sameText: (out.tunnelRecorded.text || "").trim() === (out.tunnelWav.text || "").trim(),
  }));
}

main().catch((err) => { console.error(err); process.exit(1); });
