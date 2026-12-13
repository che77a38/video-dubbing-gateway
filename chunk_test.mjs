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
let worker = ctx.serviceWorkers()[0];
for (let i = 0; i < 40 && !worker; i++) await new Promise((r) => setTimeout(r, 250));
const p = await ctx.newPage();
await p.goto("https://www.bilibili.com/video/BV18iyjzZEV8/", { waitUntil: "domcontentloaded", timeout: 60000 });
await p.waitForTimeout(4000);
await p.click(".ec-floating-launch");
await p.waitForTimeout(800);
await p.evaluate(async () => { const v = document.querySelector("video"); if (v) { v.currentTime = 10; try { await v.play(); } catch {} } });
await p.waitForTimeout(1000);
const t0 = Date.now();
await p.click("[data-lumeo-toggle-session]");
const lines = []; let last = "";
for (let i = 0; i < 30; i++) {
  await p.waitForTimeout(4000);
  const r = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: "ISOLATED",
      func: () => {
        const s = window.LumeoSessionManager?.getSession?.();
        const v = document.querySelector("video");
        return {
          字幕: (document.querySelector(".ec-target")?.innerText || "").trim(),
          倍速: v ? Math.round((v.playbackRate || 1) * 1000) / 1000 : null,
          活跃源: s?.activeSources?.size ?? -1,
          timings: (s?.timings || []).slice(0, 60),
        };
      },
    });
    return res[0]?.result;
  });
  if (r?.字幕 && r.字幕 !== last) { lines.push({ at: Date.now() - t0, s: r.字幕, t: r.timings }); last = r.字幕; }
  if (!lines.length && r?.timings?.length && !globalThis.__t) { globalThis.__t = r.timings; }
}
console.log("首句:", lines.length ? Math.round(lines[0].at / 1000) + "s" : "没有");
const tl = lines[0]?.t || [];
const base = tl[0]?.at || Date.now();
console.log("步骤:");
for (const x of tl.slice(0, 40)) console.log("  +" + String(Math.round((x.at - base) / 100) / 10).padStart(6) + "s  " + x.step + (x.字节 ? " (" + x.字节 + " B)" : ""));
lines.slice(0, 8).forEach((l, i) => console.log("  " + (i+1) + ". [" + Math.round(l.at/1000) + "s] " + l.s.slice(0, 60)));
if (lines.length > 1) {
  const gaps = []; for (let i = 1; i < lines.length; i++) gaps.push(Math.round((lines[i].at - lines[i-1].at) / 1000));
  console.log("  间隔:", gaps.join(", "), "秒");
}
const anyT = globalThis.__t || lines[0]?.t || [];
if (anyT.length) {
  const b2 = anyT[0].at;
  console.log("步骤(无字幕时):");
  for (const x of anyT.slice(0, 12)) console.log("  +" + String(Math.round((x.at - b2) / 100) / 10).padStart(6) + "s  " + x.step + (x.字节 ? " (" + x.字节 + " B)" : ""));
}
await ctx.close();
