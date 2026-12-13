// See the raw text of each chunk, and how much of it repeats.
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWithFreshExtension } from "/tmp/vdg/scripts/reload_extension.mjs";
const EXT = "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome";
const USER_DIR = path.join(os.homedir(), "Library/Application Support/Google/Chrome/Default");
const cred = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".agent-reach/sessions/bili-cli/.bilibili-cli/credential.json"), "utf8"));
const ctx = await startWithFreshExtension(USER_DIR, EXT, { contextOptions: { headless: false } });
await ctx.addCookies([{ name: "SESSDATA", value: cred.sessdata, domain: ".bilibili.com", path: "/", secure: true, httpOnly: true }]);
let worker = ctx.serviceWorkers()[0];
for (let i = 0; i < 40 && !worker; i++) await new Promise((r) => setTimeout(r, 250));
await worker.evaluate(async () => {
  await chrome.storage.local.set({
    tier: "standard", targetLanguage: "zh", dubProvider: "self-hosted-gateway",
    gatewayBaseUrl: "https://voice.lingzixv.site/v1",
    gatewayToken: "c2717462bc7265df2e886e5d89495344c8aeb50c1c91c331f539aaa8644a7bc3",
    standardVoice: "zh_female_1",
  });
});
const p = await ctx.newPage();
await p.goto("https://www.bilibili.com/video/BV18iyjzZEV8/", { waitUntil: "domcontentloaded", timeout: 60000 });
await p.waitForTimeout(4000);
await p.click(".ec-floating-launch");
await p.waitForTimeout(800);
await p.evaluate(async () => { const v = document.querySelector("video"); if (v) { v.currentTime = 10; try { await v.play(); } catch {} } });
await p.waitForTimeout(1000);
await p.click("[data-lumeo-toggle-session]");
await p.waitForTimeout(120000);
// Read the text of each chunk that was recognised.
const dbg = await worker.evaluate(async () => {
  const g = await chrome.storage.local.get(["lumeoDbgB", "lumeoDbgC", "lumeoDbgD", "lumeoDbgE"]);
  return { b: g.lumeoDbgB, c: g.lumeoDbgC, d: g.lumeoDbgD, e: g.lumeoDbgE };
});
console.log("算出来的边界:", JSON.stringify(dbg.b));
console.log("发出的边界:", JSON.stringify(dbg.c));
console.log("元数据:", JSON.stringify(dbg.d));
console.log("每块:", JSON.stringify(dbg.e));
const texts = await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
  const res = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: "ISOLATED",
    func: () => (window.LumeoSessionManager?.getSession?.()?.chunkTexts || []),
  });
  return res[0]?.result || [];
});
console.log("各块识别后的文本:");
texts.forEach((t, i) => {
  const cur = String(t?.原文 || "");
  const prev = i > 0 ? String(texts[i-1]?.原文 || "") : "";
  // 上一块的末尾三个词
  const tail = prev.split(/\s+/).filter(Boolean).slice(-3).join(" ");
  const head = cur.split(/\s+/).filter(Boolean).slice(0, 3).join(" ");
  // 找最长的重复:上一块的末尾 N 个词 == 本块开头 N 个词
  const pw = prev.split(/\s+/).filter(Boolean).map(w=>w.toLowerCase());
  const cw = cur.split(/\s+/).filter(Boolean).map(w=>w.toLowerCase());
  let best = 0;
  for (let n = Math.min(6, pw.length, cw.length); n >= 1; n--) {
    const a = pw.slice(pw.length - n).join(" ");
    const b = cw.slice(0, n).join(" ");
    if (a === b) { best = n; break; }
  }
  console.log(`  ${i + 1}. ${cur.slice(0, 55)}`);
  if (i > 0) console.log(`      切分前: ${String(t?.切分前 || "").slice(0, 70)}`);
  if (prev) console.log(`      上一块末尾: "...${tail}"  |  本块开头: "${head}"  ${best ? "← 重复 " + best + " 个词" : "无重复"}`);
});
await ctx.close();
