(() => {
  "use strict";

  if (window.LumeoPlatformAdapters?.__loaded) return;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const YouTubeAdapter = {
    name: "youtube",
    isMatch: (url = window.location.href) => {
      try {
        const host = new URL(url).hostname;
        return host === "youtube.com" || host.endsWith(".youtube.com") ||
          host === "youtu.be" || host.endsWith(".youtu.be");
      } catch {
        const host = window.location.hostname;
        return host === "youtube.com" || host.endsWith(".youtube.com") ||
          host === "youtu.be" || host.endsWith(".youtu.be");
      }
    },
    getVideoElement: () => {
      return document.querySelector("video.html5-main-video") || document.querySelector("video");
    },
    getVideoId: (url = window.location.href) => {
      try {
        const parsed = new URL(url);
        if (parsed.hostname === "youtu.be" || parsed.hostname.endsWith(".youtu.be")) {
          const id = parsed.pathname.replace(/^\/+/, "").split("/")[0];
          if (id) return id;
        }
        return (
          parsed.searchParams.get("v") ||
          parsed.pathname.match(/\/(shorts|live)\/([a-zA-Z0-9_-]+)/)?.[2] ||
          null
        );
      } catch {
        return null;
      }
    },
    triggerCCButton: async () => {
      const button = document.querySelector(".ytp-subtitles-button");
      if (!button) return false;
      const wasOn = button.getAttribute("aria-pressed") === "true";
      if (!wasOn) {
        button.click();
        await sleep(700);
      }
      return true;
    },
    readLiveSubtitles: () => {
      const win = document.querySelector(".ytp-caption-window-bottom") ||
                  document.querySelector(".ytp-caption-window-top") ||
                  document.querySelector(".ytp-caption-window-rollup") ||
                  document.querySelector(".html5-video-player .ytp-caption-window-container");
      const segs = win ? win.querySelectorAll(".ytp-caption-segment") : document.querySelectorAll(".ytp-caption-segment");
      if (!segs.length) return "";
      return Array.from(segs).map((s) => s.textContent || "").join(" ").replace(/\s+/g, " ").trim();
    }
  };

  // Bilibili draws its own subtitles instead of exposing them as <track>
  // elements, so the generic adapter can never see them. The player API does
  // list them, though: /x/player/v2 answers with subtitle.subtitles[], each
  // entry carrying a lan code and a subtitle_url. Reading the subtitle from
  // there is what makes the caption tier work on Bilibili at all.
  //
  // The video element is also not a plain <video>: the player wraps it in
  // .bpx-player-container, and a page can carry several players (one per
  // episode of a multi-part video), so the container marks the one in play.
  const BilibiliAdapter = {
    name: "bilibili",
    isMatch: (url = window.location.href) => {
      try {
        const host = new URL(url).hostname;
        return host === "bilibili.com" || host.endsWith(".bilibili.com");
      } catch {
        const host = window.location.hostname;
        return host === "bilibili.com" || host.endsWith(".bilibili.com");
      }
    },
    getVideoElement: () => {
      const videos = Array.from(document.querySelectorAll("video"));
      if (!videos.length) return null;
      // Prefer the video inside a player container: a page can hold a second
      // player for another part, and the container marks the one in play.
      const inPlayer = videos.filter(v => v.closest(".bpx-player-container, .bpx-player"));
      const pool = inPlayer.length ? inPlayer : videos;
      if (pool.length === 1) return pool[0];
      // Several candidates left. The one that is playing is the one the
      // viewer is watching; fall back to the first visible one.
      const playing = pool.find(v => !v.paused && !v.ended);
      if (playing) return playing;
      const visible = pool.find(v => {
        const rect = typeof v.getBoundingClientRect === "function" ? v.getBoundingClientRect() : null;
        if (!rect) return true;
        return rect.width > 0 && rect.height > 0;
      });
      return visible || pool[0];
    },
    getVideoId: (url = window.location.href) => {
      try {
        const parsed = new URL(url);
        const bv = parsed.pathname.match(/\/(BV[0-9A-Za-z]+)/)?.[1];
        if (bv) return bv;
        const av = parsed.pathname.match(/\/(av\d+)/i)?.[1];
        if (av) return av.toLowerCase();
        return null;
      } catch {
        return null;
      }
    },
    // The player exposes its own subtitle switch. The label is localised, so
    // match on the icon name too: the setting is the one with a "cc"/"字幕"
    // glyph in its icon font.
    triggerCCButton: async () => {
      const selectors = [
        ".bpx-player-subtitle-panel",
        ".bpx-player-video-control-subtitle",
        "[class*='subtitle'][class*='switch']",
        ".bpx-player-ctrl-subtitle",
      ];
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el && typeof el.click === "function") {
          el.click();
          await sleep(300);
          return true;
        }
      }
      return false;
    },
    readLiveSubtitles: () => {
      // The rendered subtitle lives in a container whose class carries the
      // text of the line. The player renames that class between releases,
      // so match on the shape rather than one fixed name.
      const containers = Array.from(
        document.querySelectorAll(
          ".bpx-player-subtitle-panel, .bpx-player-subtitle-wrap, [class*='subtitle']"
        )
      );
      if (!containers.length) return "";

      // The panel also holds the settings button and the language list, so
      // read the text nodes rather than the container's text: a button
      // contributes its label, which would end up in the translation.
      const texts = [];
      for (const container of containers) {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          const raw = (node.textContent || "").trim();
          // A spoken line is one or two short sentences. Anything longer is
          // a control label or a language name.
          const isControl = node.parentElement?.closest(
            "button, a, [role='button'], [class*='switch'], [class*='btn'], [class*='option'], [class*='menu']"
          );
          if (raw && raw.length < 120 && !isControl) texts.push(raw);
          node = walker.nextNode();
        }
      }
      return texts.join(" ").replace(/\s+/g, " ").trim();
    },
  };

  const GenericAdapter = {
    name: "generic",
    isMatch: () => true,
    getVideoElement: () => document.querySelector("video"),
    getVideoId: (url = window.location.href) => {
      try {
        const parsed = new URL(url);
        if (parsed.searchParams.get("v")) return parsed.searchParams.get("v");
        const shortsMatch = parsed.pathname.match(/\/shorts\/([a-zA-Z0-9_-]+)/);
        if (shortsMatch) return shortsMatch[1];
        const watchMatch = parsed.pathname.match(/\/watch\/(\d+)/);
        if (watchMatch) return watchMatch[1];
        if (parsed.pathname !== "/" && parsed.pathname !== "") {
          return parsed.hostname + parsed.pathname;
        }
        return "generic-video";
      } catch {
        return "generic-video";
      }
    },
    triggerCCButton: async () => {
      const selectors = [
        "button[aria-label*='captions']",
        "button[aria-label*='subtitles']",
        ".netflix-subtitles-button",
        ".udemy-captions-button"
      ];
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el && typeof el.click === "function") {
          el.click();
          return true;
        }
      }
      return false;
    },
    readLiveSubtitles: () => {
      const selectors = [
        ".player-timedtext-text-container", // Netflix
        ".captions-display--captions-container", // Udemy
        ".jw-text-track-container", // JWPlayer
        ".video-js .vjs-text-track-display", // VideoJS
        ".subtitles", ".captions"
      ];
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el && el.textContent) {
          return el.textContent.replace(/\s+/g, " ").trim();
        }
      }
      const video = document.querySelector("video");
      if (video) {
        for (const track of video.textTracks || []) {
          if ((track.mode === "showing" || track.mode === "hidden") && track.activeCues) {
            const texts = Array.from(track.activeCues).map(c => c.text || "");
            if (texts.join("").trim()) {
              return texts.join(" ").replace(/\s+/g, " ").trim();
            }
          }
        }
      }
      return "";
    }
  };

  // Order matters: the first adapter whose isMatch accepts the URL wins, and
  // the generic adapter accepts everything, so it has to come last.
  const adapters = [YouTubeAdapter, BilibiliAdapter, GenericAdapter];
  function getAdapter(url = window.location.href) {
    return adapters.find(a => a.isMatch(url)) || GenericAdapter;
  }

  window.LumeoPlatformAdapters = {
    __loaded: true,
    getAdapter,
    adapters,
  };
})();
