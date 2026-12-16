// Live end-to-end test of the Standard (gateway) dubbing pipeline.
//
// Unlike tests/standard-pipeline.test.mjs — which stubs fetch and the audio
// graph — this file drives the REAL self-hosted gateway (STT -> translate ->
// TTS) and the REAL WebAudio decode/playback path, so it catches the class
// of bug the unit tests cannot: a request shape the gateway accepts but that
// returns silence, or a pipeline that completes but never schedules audio.
//
// The test is skipped unless LUMEO_GATEWAY_BASE is set:
//   LUMEO_GATEWAY_BASE=https://voice.lingzixv.site/v1 \
//   LUMEO_GATEWAY_TOKEN=<token> \
//   LUMEO_GATEWAY_SAMPLE_WAV=/path/to/16k-mono-speech.wav \
//   node node_modules/.bin/vitest run tests/standard-gateway-live.test.mjs

import { describe, it, expect, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

// Vitest runs this file in a jsdom environment, and jsdom's FormData is not
// the one Node's undici `fetch` knows how to serialise: it sends
// `Content-Type: text/plain` with the body `[object FormData]`, so the
// gateway answers HTTP 422 "Field required: file".
//
// The extension in a real browser has no such problem, so the test builds the
// multipart body itself. That exercises the same wire format the browser
// produces without depending on either implementation.
// A FormData stand-in that serialises itself.
//
// Vitest runs this file in a jsdom environment. jsdom replaces the global
// Blob/File classes with its own, and Node's undici `fetch` refuses those:
// `FormData.append` throws "Expected value to be an instance of Blob", and a
// jsdom FormData is sent as `text/plain` with the body `[object FormData]`.
// The gateway then answers HTTP 422 "Field required: file".
//
// A real browser has neither problem, so this class produces the same
// multipart bytes the browser would and lets the test exercise the wire
// format the extension actually uses.
class MultipartFormData {
  constructor() { this.parts = []; }
  append(name, value, filename) {
    // A filename means a file part; without one it is a plain text field.
    // The gateway expects `model` and `response_format` as strings.
    const isFile = typeof filename === "string";
    const bytes = value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(value);
    this.parts.push({
      name,
      bytes,
      filename: isFile ? filename : undefined,
      contentType: isFile ? "audio/wav" : undefined,
    });
  }
  get(name) {
    const found = this.parts.find((p) => p.name === name);
    return found ? found.bytes : null;
  }
  entries() { return this.parts.map((p) => [p.name, p.bytes]); }
  [Symbol.iterator]() { return this.entries()[Symbol.iterator](); }
  // The body fetch should send.
  toBody() {
    const boundary = `----lumeo${Math.random().toString(36).slice(2)}`;
    const encoder = new TextEncoder();
    const chunks = [];
    for (const part of this.parts) {
      const disposition = part.filename
        ? `form-data; name="${part.name}"; filename="${part.filename}"`
        : `form-data; name="${part.name}"`;
      chunks.push(encoder.encode(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n` +
        (part.contentType ? `Content-Type: ${part.contentType}\r\n` : "") +
        "\r\n",
      ));
      chunks.push(part.bytes);
      chunks.push(encoder.encode("\r\n"));
    }
    chunks.push(encoder.encode(`--${boundary}--\r\n`));
    const total = chunks.reduce((sum, c) => sum + c.length, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
    return { body, contentType: `multipart/form-data; boundary=${boundary}` };
  }
}

function multipartBody(fields) {
  const boundary = `----lumeo${Math.random().toString(36).slice(2)}`;
  const encoder = new TextEncoder();
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    const head = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"` +
        (value.filename ? `; filename="${value.filename}"` : "") +
        "\r\n" +
        (value.contentType ? `Content-Type: ${value.contentType}\r\n` : "") +
        "\r\n",
    );
    const body = typeof value.data === "string" ? encoder.encode(value.data) : value.data;
    const tail = encoder.encode("\r\n");
    parts.push(head, body, tail);
  }
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return { body: out, contentType: `multipart/form-data; boundary=${boundary}` };
}

const BASE = String(process.env.LUMEO_GATEWAY_BASE || "").replace(/\/+$/, "");
const TOKEN = String(process.env.LUMEO_GATEWAY_TOKEN || "");
const LIVE = Boolean(BASE && TOKEN);

// A 5-second synthetic speech-like WAV at 16 kHz mono. It is not real speech,
// so the gateway STT may return an empty or noisy transcript; the point of the
// live test is that the HTTP contract, the WAV encoding, and the playback
// scheduling all work against the real server.
function makeSilenceWav(seconds = 2, rate = 16000) {
  const samples = Math.floor(seconds * rate);
  const dataSize = samples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  let p = 0;
  const wstr = (s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(p++, s.charCodeAt(i)); };
  const w32 = (n) => { view.setUint32(p, n, true); p += 4; };
  const w16 = (n) => { view.setUint16(p, n, true); p += 2; };
  wstr("RIFF"); w32(36 + dataSize); wstr("WAVE");
  wstr("fmt "); w32(16); w16(1); w16(1); w32(rate);
  w32(rate * 2); w16(2); w16(16);
  wstr("data"); w32(dataSize);
  // A quiet 220 Hz tone so the encoder is not writing pure zeros.
  for (let i = 0; i < samples; i += 1) {
    const s = 0.05 * Math.sin((2 * Math.PI * 220 * i) / rate);
    view.setInt16(p, s * 0x7fff, true);
    p += 2;
  }
  return new Uint8Array(buffer);
}

describe("Standard pipeline against the live gateway", () => {
  it("sends the prompt so that the provider can cache it", async () => {
    // The reason the previous lines moved out of the system prompt is that
    // the provider only caches a prompt that stays the same from one chunk
    // to the next. This drives the real pipeline and inspects the request
    // it builds.
    //
    // Since the 13-12 the extension asks the gateway for the recognition
    // and the translation together, so the message the provider sees is
    // built by the gateway. What the extension is responsible for is
    // sending the two parts in the right places: the system prompt — the
    // part that stays the same — as the system prompt, and the previous
    // lines — the part that changes — as the context.
    //
    // This test used to look at a /chat/completions request, but that
    // path is only the fallback now: the gateway hands the translation
    // back with the words, so the request never goes there. And it was
    // skipped unless the live gateway was set, even though it stubs the
    // fetch and never touches the gateway at all.
    const { window } = await createSandboxWindow();
    loadService("ui/voice-picker.js", window);
    loadService("pipelines/standard.js", window);
    const api = window.LumeoStandardPipeline;

    const seen = [];
    const fetchFn = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/audio/transcribe-and-translate")) {
        // The gateway answers with the words and the translation together.
        // The form is what is being looked at here.
        const form = init.body;
        seen.push({
          system: form.__fields?.system_prompt,
          context: form.__fields?.context,
        });
        return { ok: true, status: 200, json: async () => ({
          text: "we visited the temple and met the teacher there",
          translation: "\u6211\u4eec\u53bb\u8fc7\u4e86\u5bfa\u5802\u3002",
        }) };
      }
      if (u.endsWith("/audio/transcriptions")) {
        return { ok: true, status: 200, json: async () => ({ text: "we visited the temple and met the teacher there" }) };
      }
      if (u.endsWith("/chat/completions")) {
        seen.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "\u6211\u4eec\u53bb\u8fc7\u4e86\u5bfa\u5802\u3002" } }] }) };
      }
      if (u.endsWith("/audio/speech")) {
        return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(64) };
      }
      throw new Error("unexpected url " + u);
    });

    const session = {
      token: 7,
      kymaKey: TOKEN,
      audioCtx: null,
      outputGain: {},
      nextPlayAt: 0,
      abortController: new AbortController(),
      contextLines: ["the weather in tokyo is beautiful today"],
    };

    const formFields = {};
    const FormDataStandIn = vi.fn(function() {
      return {
        append: vi.fn((name, value) => { formFields[name] = value; }),
      };
    });

    await api.processChunk(session, { size: 3000 }, {
      getActiveSession: () => session,
      getPageToken: () => 7,
      getSettings: () => ({
        targetLanguage: "zh",
        standardVoice: "zh_female_1",
        geminiModel: "gemini-3.5-flash-lite",
      }),
      langNameByCode: { zh: "\u4e2d\u6587" },
      kymaBase: BASE,
      audioUtils: { webmBlobToWav: vi.fn(async () => new Blob(["wav"])) },
      fetch: fetchFn,
      FormData: FormDataStandIn,
      parseKymaError: vi.fn(),
      onSourceText: vi.fn(),
      onTargetText: vi.fn(),
      onChunkDone: vi.fn(),
      onError: vi.fn(),
    });

    expect(seen.length).toBeGreaterThan(0);

    // The part that stays the same from one chunk to the next is sent as
    // the system prompt, and it does not carry the previous lines.
    const system = formFields.system_prompt || "";
    expect(system).toContain("last line");
    expect(system).not.toContain("Previous transcript");

    // The previous lines travel with the sentence, in the context slot.
    const context = formFields.context || "";
    expect(context).toContain("Previous transcript");
    expect(context).toContain("the weather in tokyo is beautiful today");
  });

  it.skipIf(!LIVE)("completes STT -> translate -> TTS and schedules audible audio", async () => {
    const { window } = await createSandboxWindow();
    loadService("ui/voice-picker.js", window);
    loadService("pipelines/standard.js", window);
    const api = window.LumeoStandardPipeline;

    // --- 1. The gateway answers the exact requests the pipeline sends. ---
    const voicesRes = await fetch(`${BASE}/voices`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(voicesRes.status).toBe(200);
    const voicesBody = await voicesRes.json();
    const gatewayVoices = Array.isArray(voicesBody) ? voicesBody : voicesBody.voices;
    expect(Array.isArray(gatewayVoices)).toBe(true);
    expect(gatewayVoices.length).toBeGreaterThan(0);

    // --- 2. STT accepts the WAV the pipeline builds. ---
    const { body: sttPayload, contentType: sttType } = multipartBody({
      file: { data: new Uint8Array(makeSilenceWav(2)), filename: "chunk.wav", contentType: "audio/wav" },
      model: { data: "whisper-v3-turbo" },
      response_format: { data: "json" },
    });
    const sttRes = await fetch(`${BASE}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": sttType },
      body: sttPayload,
    });
    expect(sttRes.status).toBe(200);
    const sttBody = await sttRes.json();
    expect(typeof sttBody.text).toBe("string");

    // --- 3. TTS returns real audio for the gateway's own voice id. ---
    const voiceId = gatewayVoices[0];
    const speechRes = await fetch(`${BASE}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "minimax-speech-turbo",
        input: "这是一次实时配音链路测试。",
        voice_id: voiceId,
        response_format: "mp3",
      }),
    });
    expect(speechRes.status).toBe(200);
    const audio = await speechRes.arrayBuffer();
    expect(audio.byteLength).toBeGreaterThan(1000);

    // --- 4. The pipeline schedules that audio on the AudioContext. ---
    const scheduled = [];
    const started = [];
    const gainNode = {
      gain: {
        value: 1,
        cancelScheduledValues() {},
        setValueAtTime() {},
        linearRampToValueAtTime() {},
      },
      connect: (n) => scheduled.push(n),
    };
    const audioCtx = {
      currentTime: 100,
      state: "running",
      destination: { id: "destination" },
      createGain: () => gainNode,
      createBufferSource: () => ({
        buffer: null,
        playbackRate: { value: 1 },
        connect: (n) => { started.push(n); },
        start: (at) => { scheduled.push(at); },
        stop() {},
        addEventListener() {},
      }),
      decodeAudioData: async (buf) => {
        expect(buf.byteLength).toBeGreaterThan(1000);
        return { duration: 2.4, sampleRate: 22050, numberOfChannels: 1, length: 52920 };
      },
    };
    const session = {
      token: 1,
      kymaKey: TOKEN,
      audioCtx,
      outputGain: gainNode,
      nextPlayAt: 0,
      activeSources: new Set(),
      dubGeneration: 0,
      abortController: new AbortController(),
    };
    const errors = [];
    // The WAV the pipeline converts and posts. A synthetic tone produces an
    // empty transcript on a real speech model, and the pipeline then stops
    // before the TTS step — which is correct behaviour, but it does not
    // exercise the interesting part. So the test needs real speech.
    //
    // `LUMEO_GATEWAY_SAMPLE_WAV` should point at a 16 kHz mono WAV containing
    // someone talking. Without it the test still checks the HTTP contract and
    // the speech payload, but it cannot assert that audio was scheduled.
    const samplePath = String(process.env.LUMEO_GATEWAY_SAMPLE_WAV || "");
    const wav = samplePath
      ? new Uint8Array(await readFile(samplePath))
      : new Uint8Array(makeSilenceWav(2));
    const hasSpeech = Boolean(samplePath);
    // The pipeline posts its FormData straight to fetch. Here the FormData is
    // a MultipartFormData, so serialise it first.
    const multipartFetch = async (url, init = {}) => {
      if (init.body instanceof MultipartFormData) {
        const { body, contentType } = init.body.toBody();
        return fetch(url, {
          ...init,
          headers: { ...(init.headers || {}), "Content-Type": contentType },
          body,
        });
      }
      return fetch(url, init);
    };
    await api.processChunk(session, { size: 4000, __lumeoChunk: { index: 0, sourceStartMs: 0, sourceEndMs: 5000 } }, {
      getActiveSession: () => session,
      getPageToken: () => 1,
      getSettings: () => ({
        targetLanguage: "zh",
        standardVoice: voiceId,
        gatewayTranslateModel: "gemini-3.5-flash-lite",
        gatewaySpeechModel: "minimax-speech-turbo",
        gatewaySttModel: "whisper-v3-turbo",
      }),
      langNameByCode: { zh: "Chinese" },
      kymaBase: BASE,
      translateModel: "gemini-3.5-flash-lite",
      speechModel: "minimax-speech-turbo",
      sttModel: "whisper-v3-turbo",
      audioUtils: { webmBlobToWav: async () => wav },
      fetch: multipartFetch,
      FormData: MultipartFormData,
      parseKymaError: (status, body) => ({ status, user: `网关错误 ${status}: ${body}` }),
      getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
      onError: (e) => errors.push(e),
      onSourceText: () => {},
      onTargetText: () => {},
      onChunkDone: () => {},
    });

    expect(errors).toEqual([]);
    if (!hasSpeech) {
      // Without real speech the transcription is empty and the pipeline stops
      // on purpose. The HTTP contract above is still verified.
      return;
    }
    // The decode happened and a source was scheduled onto the output gain.
    expect(started).toContain(gainNode);
    expect(scheduled.some((v) => typeof v === "number")).toBe(true);
  }, 120000);

  it.skipIf(!LIVE)("the gateway accepts the exact speech payload the pipeline posts", async () => {
    // standard.js posts `voice_id`; tts-browser.js posts `voice`. Both must
    // work against the gateway, otherwise the caption tier and the standard
    // tier disagree about which key the server understands.
    const body = (key) => ({
      model: "minimax-speech-turbo",
      input: "参数名兼容性测试。",
      [key]: "default",
      response_format: "mp3",
    });
    for (const key of ["voice_id", "voice"]) {
      const res = await fetch(`${BASE}/audio/speech`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body(key)),
      });
      expect(res.status, `gateway rejected payload with "${key}"`).toBe(200);
      const buf = await res.arrayBuffer();
      expect(buf.byteLength).toBeGreaterThan(1000);
    }
  }, 120000);
});
