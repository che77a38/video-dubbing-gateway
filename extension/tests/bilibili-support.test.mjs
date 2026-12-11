import { describe, it, expect, beforeEach } from "vitest";
import { createSandboxWindow, loadService } from "./helpers/load-service.mjs";

describe("lib/platform-adapters.js — Bilibili", () => {
  let win;
  let api;

  beforeEach(async () => {
    ({ window: win } = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/",
    }));
    loadService("lib/platform-adapters.js", win);
    api = win.LumeoPlatformAdapters;
  });

  it("matches bilibili.com and its subdomains", () => {
    const adapter = api.getAdapter("https://www.bilibili.com/video/BV1BJgC6yE3s/");
    expect(adapter.name).toBe("bilibili");
    expect(api.getAdapter("https://m.bilibili.com/video/BV1x").name).toBe("bilibili");
  });

  it("does not claim youtube or an unrelated host", () => {
    expect(api.getAdapter("https://www.youtube.com/watch?v=abc").name).toBe("youtube");
    expect(api.getAdapter("https://example.com/video").name).toBe("generic");
  });

  it("is picked for the live page it is running on", () => {
    // The adapter reads window.location.href by default.
    expect(api.getAdapter().name).toBe("bilibili");
  });

  it("extracts the BV id so the caption cache keys per video", () => {
    const adapter = api.getAdapter("https://www.bilibili.com/video/BV1BJgC6yE3s/");
    expect(adapter.getVideoId("https://www.bilibili.com/video/BV1BJgC6yE3s/")).toBe("BV1BJgC6yE3s");
  });

  it("extracts an av id in lower case", () => {
    const adapter = api.getAdapter("https://www.bilibili.com/video/av123456/");
    expect(adapter.getVideoId("https://www.bilibili.com/video/av123456/")).toBe("av123456");
  });

  it("returns null for a URL without a video id instead of a made up one", () => {
    // A made up id would poison the caption cache: two different videos
    // would share one cache entry.
    const adapter = api.getAdapter("https://www.bilibili.com/");
    expect(adapter.getVideoId("https://www.bilibili.com/")).toBe(null);
  });

  it("finds the video inside the player container", () => {
    win.document.body.innerHTML = `
      <div class="bpx-player-container">
        <video id="real"></video>
      </div>
    `;
    const adapter = api.getAdapter();
    const video = adapter.getVideoElement();
    expect(video).toBeTruthy();
    expect(video.id).toBe("real");
  });

  it("picks the playing video when a page carries more than one player", () => {
    // A multi-part video page can hold a second player for another part.
    // The one that is playing is the one the viewer is watching.
    win.document.body.innerHTML = `
      <div class="bpx-player-container"><video id="idle"></video></div>
      <div class="bpx-player-container"><video id="playing"></video></div>
    `;
    const idle = win.document.getElementById("idle");
    const playing = win.document.getElementById("playing");
    Object.defineProperty(idle, "paused", { value: true, configurable: true });
    Object.defineProperty(playing, "paused", { value: false, configurable: true });
    Object.defineProperty(idle, "ended", { value: false, configurable: true });
    Object.defineProperty(playing, "ended", { value: false, configurable: true });

    const adapter = api.getAdapter();
    expect(adapter.getVideoElement().id).toBe("playing");
  });

  it("prefers a video inside a player container over a loose one", () => {
    win.document.body.innerHTML = `
      <video id="loose"></video>
      <div class="bpx-player-container"><video id="inPlayer"></video></div>
    `;
    const adapter = api.getAdapter();
    expect(adapter.getVideoElement().id).toBe("inPlayer");
  });

  it("falls back to any video when there is no player container", () => {
    win.document.body.innerHTML = `<video id="loose"></video>`;
    const adapter = api.getAdapter();
    expect(adapter.getVideoElement()?.id).toBe("loose");
  });

  it("returns null when the page has no video at all", () => {
    win.document.body.innerHTML = `<div>nothing here</div>`;
    const adapter = api.getAdapter();
    expect(adapter.getVideoElement()).toBe(null);
  });

  it("reads rendered subtitle text out of the subtitle panel", () => {
    win.document.body.innerHTML = `
      <div class="bpx-player-subtitle-panel">
        <span class="bpx-player-subtitle-text">这是一行中文字幕</span>
      </div>
    `;
    const adapter = api.getAdapter();
    expect(adapter.readLiveSubtitles()).toContain("这是一行中文字幕");
  });

  it("keeps a Chinese line intact, which has no spaces to split on", () => {
    win.document.body.innerHTML = `
      <div class="bpx-player-subtitle-panel"><span>这是一行没有空格的中文字幕</span></div>
    `;
    const adapter = api.getAdapter();
    expect(adapter.readLiveSubtitles()).toBe("这是一行没有空格的中文字幕");
  });

  it("leaves the settings button out of the subtitle text", () => {
    // The panel carries the switch and the language list next to the line.
    // Their labels would otherwise be translated as if they were spoken.
    win.document.body.innerHTML = `
      <div class="bpx-player-subtitle-panel">
        <span>你好世界</span>
        <button>字幕设置</button>
      </div>
    `;
    const adapter = api.getAdapter();
    const text = adapter.readLiveSubtitles();
    expect(text).toContain("你好世界");
    expect(text).not.toContain("字幕设置");
  });

  it("returns an empty string when no subtitle is on screen", () => {
    win.document.body.innerHTML = `<div class="bpx-player-subtitle-panel"></div>`;
    const adapter = api.getAdapter();
    expect(adapter.readLiveSubtitles()).toBe("");
  });

  it("clicks the player subtitle switch when there is one", async () => {
    win.document.body.innerHTML = `
      <button class="bpx-player-subtitle-panel" id="cc"></button>
    `;
    let clicked = 0;
    win.document.getElementById("cc").addEventListener("click", () => { clicked += 1; });
    const adapter = api.getAdapter();
    const ok = await adapter.triggerCCButton();
    expect(ok).toBe(true);
    expect(clicked).toBe(1);
  });

  it("reports that the switch is missing rather than pretending", async () => {
    win.document.body.innerHTML = `<div></div>`;
    const adapter = api.getAdapter();
    expect(await adapter.triggerCCButton()).toBe(false);
  });
});

describe("services/captions.js — Bilibili subtitles", () => {
  let win;
  let api;

  function setupBilibiliPage({ aid = "116963015661353", cid = "40193034846", pages } = {}) {
    win.__INITIAL_STATE__ = {
      aid: Number(aid),
      cid: Number(cid),
      videoData: pages ? { aid: Number(aid), cid: Number(cid), pages } : undefined,
    };
    return win;
  }

  beforeEach(async () => {
    ({ window: win } = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/",
    }));
    // The real code pauses between attempts so the next request lands on a
    // different backend. A test does not need to wait that out.
    win.LUMEO_BILIBILI_PROBE_PAUSE_MS = 0;
    loadService("lib/platform-adapters.js", win);
    loadService("services/captions.js", win);
    api = win.LumeoCaptions;
    setupBilibiliPage();
  });

  it("reads the aid and cid out of the page state", () => {
    const ids = api.readBilibiliIds();
    expect(ids.aid).toBe("116963015661353");
    expect(ids.cid).toBe("40193034846");
  });

  it("picks the cid of the requested part of a multi-part video", async () => {
    // A fresh sandbox: jsdom refuses to navigate, so the query string has to
    // be part of the URL the window starts with.
    const part2 = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/?p=2",
    });
    loadService("lib/platform-adapters.js", part2.window);
    loadService("services/captions.js", part2.window);
    part2.window.__INITIAL_STATE__ = {
      aid: 116963015661353,
      cid: 40193034846,
      videoData: {
        aid: 116963015661353,
        cid: 40193034846,
        pages: [{ cid: 111 }, { cid: 222 }, { cid: 333 }],
      },
    };
    const ids = part2.window.LumeoCaptions.readBilibiliIds();
    expect(ids.cid).toBe("222");
  });

  it("uses the first part when the URL names no part", () => {
    setupBilibiliPage({
      pages: [{ cid: 111 }, { cid: 222 }],
    });
    const ids = api.readBilibiliIds();
    expect(ids.cid).toBe("111");
  });

  it("does not throw when the URL names a part that does not exist", async () => {
    // A link can carry an old ?p= for a video that was split differently.
    // Indexing past the end of the list must not take the whole page down.
    const stale = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/?p=9",
    });
    loadService("lib/platform-adapters.js", stale.window);
    loadService("services/captions.js", stale.window);
    stale.window.__INITIAL_STATE__ = {
      aid: 116963015661353,
      cid: 40193034846,
      videoData: { pages: [{ cid: 111 }] },
    };
    const ids = stale.window.LumeoCaptions.readBilibiliIds();
    expect(ids.cid).toBe("111");
    expect(ids.aid).toBe("116963015661353");
  });

  it("prefers the exact language over an AI generated track", () => {
    const tracks = [
      { lan: "ai-zh", lan_doc: "中文（自动生成）" },
      { lan: "en", lan_doc: "English" },
    ];
    expect(api.pickBilibiliTrack(tracks, "en")?.lan).toBe("en");
  });

  it("falls back to the Chinese track when the wanted language is missing", () => {
    const tracks = [
      { lan: "ai-zh", lan_doc: "中文（自动生成）" },
      { lan: "ja", lan_doc: "日本語" },
    ];
    expect(api.pickBilibiliTrack(tracks, "de")?.lan).toBe("ai-zh");
  });

  it("returns null when the platform lists no track at all", () => {
    expect(api.pickBilibiliTrack([], "zh")).toBe(null);
    expect(api.pickBilibiliTrack(null, "zh")).toBe(null);
  });

  it("turns the player API subtitle list into cues", async () => {
    // The address of a subtitle file starts with the aid and the cid of the
    // video it belongs to, run together.
    win.fetch = async (url) => {
      if (String(url).includes("/x/player/v2")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  {
                    lan: "ai-zh",
                    lan_doc: "中文",
                    subtitle_url: "//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/11696301566135340193034846hash",
                  },
                ],
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          body: [
            { from: 0.5, to: 2.25, content: "第一句话" },
            { from: 2.25, to: 4.0, content: "第二句话" },
          ],
        }),
      };
    };

    const source = await api.fetchBilibiliSubtitles("zh");
    expect(source).toBeTruthy();
    expect(source.cues.length).toBe(2);
    expect(source.cues[0]).toMatchObject({ start: 0.5, end: 2.25, text: "第一句话" });
    expect(source.sourceLanguage).toBe("zh");
    expect(source.aiGenerated).toBe(true);
    expect(source.bilibili).toBe(true);
  });

  it("refuses a track whose address belongs to another video", async () => {
    // The player API sometimes answers with the track of a different video.
    // Using it would put the wrong text under the wrong frames.
    win.fetch = async (url) => {
      if (String(url).includes("/x/player/v2")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  {
                    lan: "ai-zh",
                    subtitle_url: "//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/1131978896878962600022837hash",
                  },
                ],
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: [{ from: 0, to: 1, content: "别的视频的字幕" }] }),
      };
    };

    expect(await api.fetchBilibiliSubtitles("zh")).toBe(null);
  });

  it("accepts a track once one answer carries this video's address", async () => {
    // The backend that answers is picked at random, so the question is asked
    // more than once and the first answer that names this video is used.
    let calls = 0;
    win.fetch = async (url) => {
      if (String(url).includes("/x/player/v2")) {
        calls += 1;
        const own = calls >= 3;
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  {
                    lan: "ai-zh",
                    subtitle_url: own
                      ? "//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/11696301566135340193034846hash"
                      : "//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/9999999999999999999999999hash",
                  },
                ],
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: [{ from: 0, to: 1, content: "对的字幕" }] }),
      };
    };

    const source = await api.fetchBilibiliSubtitles("zh");
    expect(source).toBeTruthy();
    expect(source.cues[0].text).toBe("对的字幕");
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it("drops lines that have no text or no duration", async () => {
    win.fetch = async (url) => {
      if (String(url).includes("/x/player/v2")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  { lan: "zh-CN", subtitle_url: "//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/11696301566135340193034846hash" },
                ],
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          body: [
            { from: 0, to: 1, content: "有内容的" },
            { from: 1, to: 2, content: "   " },
            { from: 2, to: 2, content: "零时长" },
          ],
        }),
      };
    };

    const source = await api.fetchBilibiliSubtitles("zh");
    expect(source.cues.length).toBe(1);
    expect(source.cues[0].text).toBe("有内容的");
  });

  it("returns null when the video has no subtitle track", async () => {
    win.fetch = async () => ({
      ok: true,
      json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }),
    });
    expect(await api.fetchBilibiliSubtitles("zh")).toBe(null);
  });

  it("returns null when the player API reports an error", async () => {
    win.fetch = async () => ({
      ok: true,
      json: async () => ({ code: -403, message: "access denied" }),
    });
    expect(await api.fetchBilibiliSubtitles("zh")).toBe(null);
  });

  it("returns null when the request fails outright", async () => {
    win.fetch = async () => { throw new Error("network down"); };
    expect(await api.fetchBilibiliSubtitles("zh")).toBe(null);
  });

  it("routes a Bilibili page to the player API instead of the generic track reader", async () => {
    const calls = [];
    win.fetch = async (url) => {
      calls.push(String(url));
      return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
    };

    const diagnostics = {};
    const result = await api.fetchSubtitles({ targetLanguage: "zh", diagnostics });

    expect(result).toBe(null);
    expect(calls.some(c => c.includes("/x/player/v2"))).toBe(true);
  });

  it("sends the page as the referrer, because the API answers differently", async () => {
    // Asked with the video page as the referrer the API lists exactly that
    // video's tracks. Asked with the site root it answers with a track from
    // another video, which would hide the "no subtitles" case.
    //
    // The referrer has to go in as the fetch option: "Referer" is a
    // forbidden header name, so a page cannot set it on a cross origin
    // request and the browser drops it.
    const seen = [];
    win.fetch = async (url, init) => {
      seen.push({ url: String(url), init });
      return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
    };

    await api.fetchBilibiliSubtitles("zh");

    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.init.referrer).toBe(win.location.href);
      // The header form does not work, so the code must not use it.
      expect(call.init.headers?.Referer).toBeUndefined();
    }
  });

  it("fetches the subtitle file without credentials", async () => {
    // The subtitle file is on another host, and that host answers with a
    // wildcard origin. A request carrying credentials is not allowed to do
    // that, so it has to go without them. The address already carries the
    // signed auth_key, so the file needs no session.
    const seen = [];
    win.fetch = async (url, init) => {
      const text = String(url);
      seen.push({ text, init });
      if (text.includes("/x/player/v2")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  {
                    lan: "ai-zh",
                    subtitle_url: "//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/11696301566135340193034846hash",
                  },
                ],
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: [{ from: 0, to: 1, content: "一行" }] }),
      };
    };

    const source = await api.fetchBilibiliSubtitles("zh");
    expect(source).toBeTruthy();

    const fileCall = seen.find(c => c.text.includes("aisubtitle.hdslb.com"));
    expect(fileCall).toBeTruthy();
    expect(fileCall.init.credentials).toBe("omit");
  });
});

describe("ui/caption-fallback-choice.js — no subtitle track", () => {
  let win;

  beforeEach(async () => {
    ({ window: win } = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/",
    }));
    loadService("ui/caption-fallback-choice.js", win);
  });

  it("names the platform in the title instead of always saying YouTube", () => {
    const title = win.LumeoCaptionFallbackChoice.fallbackTitle({ platform: "bilibili" });
    expect(title).toContain("B站");
    expect(title).not.toContain("YouTube");
  });

  it("says the video has no subtitle track", () => {
    const title = win.LumeoCaptionFallbackChoice.fallbackTitle({
      reason: "no-subtitle-track",
      platform: "bilibili",
    });
    expect(title).toBe("这个视频没有字幕轨");
  });

  it("offers the standard dub as the way out when there is no track", () => {
    const wrap = win.LumeoCaptionFallbackChoice.create({
      diagnostics: { reason: "no-subtitle-track", platform: "bilibili" },
      reason: "这个视频没有字幕轨。",
      onStandard: () => {},
    });
    const buttons = Array.from(wrap.querySelectorAll("button")).map(b => b.textContent);
    expect(buttons.some(b => b.includes("标准配音"))).toBe(true);
    // The standard dub is the only route that works, so it leads.
    expect(buttons[0]).toContain("标准配音");
  });

  it("keeps the standard dub as an ordinary option when a track exists", () => {
    const wrap = win.LumeoCaptionFallbackChoice.create({
      diagnostics: { reason: "no-target-language" },
      onStandard: () => {},
    });
    const buttons = Array.from(wrap.querySelectorAll("button")).map(b => b.textContent);
    expect(buttons.some(b => b.includes("标准配音"))).toBe(true);
  });
});

describe("services/captions.js — the ids from the isolated world", () => {
  // A content script runs in the extension's own isolated world, and a
  // page's globals are not visible there. The ids of the video therefore
  // arrive by another route, and these are the routes that have to work.
  let win;
  let api;

  beforeEach(async () => {
    ({ window: win } = await createSandboxWindow({
      url: "https://www.bilibili.com/video/BV1BJgC6yE3s/",
    }));
    win.LUMEO_BILIBILI_PROBE_PAUSE_MS = 0;
    loadService("lib/platform-adapters.js", win);
    loadService("services/captions.js", win);
    api = win.LumeoCaptions;
  });

  it("reads the ids the page-world helper published", () => {
    // The helper puts them on an element, because that is what the
    // content script can reach.
    const holder = win.document.createElement("div");
    holder.id = "lumeo-bilibili-ids";
    holder.setAttribute("data-aid", "116963015661353");
    holder.setAttribute("data-cid", "40193034846");
    win.document.body.appendChild(holder);

    const ids = api.readBilibiliIds();
    expect(ids.aid).toBe("116963015661353");
    expect(ids.cid).toBe("40193034846");
  });

  it("reads the ids out of the page's own script tag", () => {
    // The page keeps its state in a script tag. The tag is part of the
    // document, so it is visible from the content script even though the
    // global the page sets is not.
    const script = win.document.createElement("script");
    script.textContent =
      'window.__INITIAL_STATE__={"spmidPrefix":"333","aid":116963015661353,'
      + '"bvid":"BV1BJgC6yE3s","cid":40193034846,"p":1};';
    win.document.body.appendChild(script);

    const ids = api.readBilibiliIds();
    expect(ids.aid).toBe("116963015661353");
    expect(ids.cid).toBe("40193034846");
  });

  it("takes the aid and the cid of the same video, not of another one", () => {
    // The tag also holds the videos the page recommends. Their numbers are
    // not wanted, so the pair is read from the one object that names the
    // video that is open.
    const script = win.document.createElement("script");
    script.textContent =
      'window.__INITIAL_STATE__={"aid":116963015661353,"bvid":"BV1BJgC6yE3s",'
      + '"cid":40193034846,"recommend":[{"aid":555,"cid":666}]};';
    win.document.body.appendChild(script);

    const ids = api.readBilibiliIds();
    expect(ids.aid).toBe("116963015661353");
    expect(ids.cid).toBe("40193034846");
  });

  it("reports that it has no ids rather than guessing when the page says nothing", () => {
    const ids = api.readBilibiliIds();
    expect(ids.aid).toBeNull();
    expect(ids.cid).toBeNull();
  });
});
