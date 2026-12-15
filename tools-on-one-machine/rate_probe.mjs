// Watch the rate of the video and see who changes it.
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWithFreshExtension } from "/tmp/vdg/scripts/reload_extension.mjs";
const EXT = "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome";
const USER_DIR = path.join(os.homedir(), "Library/Application Support/Google/Chrome/Default");
const ctx = await startWithFreshExtension(USER_DIR, EXT, { contextOptions: { headless: false } });
const p = await ctx.newPage();
await p.goto("https://www.bilibili.com/video/BV18iyjzZEV8/", { waitUntil: "domcontentloaded", timeout: 60000 });
await p.waitForTimeout(4000);
await p.evaluate(async () => {
  const v = document.querySelector("video");
  if (v) { v.currentTime = 10; try { await v.play(); } catch {} }
});
// Watch the rate without the extension doing anything.
await p.evaluate(() => {
  window.__rates = [];
  window.__w = setInterval(() => {
    const v = document.querySelector("video");
    if (v) window.__rates.push({ at: Date.now(), rate: Number(v.playbackRate), time: Number(v.currentTime) });
  }, 300);
});
// 现在让扩展接管,并统计倍速的分布
await p.evaluate(() => {
  window.__all = [];
  window.__w = setInterval(() => {
    const v = document.querySelector("video");
    if (v) {
      const r = Number(v.playbackRate);
      window.__all.push(r);
      if (r < 0.2) window.__slow = window.__slow || [];
      if (r < 0.2) window.__slow.push({ at: Date.now(), time: Number(v.currentTime) });
    }
  }, 200);
  // Catch whoever changes the rate.
  const v = document.querySelector("video");
  if (v) {
    const proto = Object.getPrototypeOf(v);
    const desc = Object.getOwnPropertyDescriptor(proto, "playbackRate");
    if (desc && desc.set) {
      Object.defineProperty(v, "playbackRate", {
        configurable: true,
        get() { return desc.get.call(this); },
        set(rate) {
          window.__setBy = window.__setBy || [];
          window.__setBy.push({ rate: Number(rate), stack: new Error().stack.slice(0, 400), at: Date.now() });
          return desc.set.call(this, rate);
        },
      });
    }
  }
});
await p.click(".ec-floating-launch");
await p.waitForTimeout(600);
await p.click("[data-lumeo-toggle-session]");
await p.waitForTimeout(90000);
const all = await p.evaluate(() => window.__all || []);
const dbg = await ctx.serviceWorkers()[0].evaluate(async () => {
  const g = await chrome.storage.local.get(["lumeoDbgRate"]);
  return g.lumeoDbgRate || null;
});
console.log("最后一次设倍速:", JSON.stringify(dbg));
const setBy = await p.evaluate(() => window.__setBy || []);
console.log("被设置过的倍速(" + setBy.length + " 次),前 3 次:");
for (const e of setBy.slice(0, 3)) console.log("   " + e.rate + " <- " + String(e.stack).split("\n").slice(1,4).join(" | "));
const counts = {};
for (const r of all) counts[r] = (counts[r] || 0) + 1;
const slow = await p.evaluate(() => window.__slow || []);
console.log("慢速的时刻:", JSON.stringify(slow));
console.log("倍速分布(采样 " + all.length + " 次):");
for (const [k, v] of Object.entries(counts).sort()) {
  console.log("   " + k + " -> " + v + " 次 (" + Math.round(v/all.length*100) + "%)");
}
await ctx.close();
