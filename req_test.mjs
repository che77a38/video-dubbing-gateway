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
// 监听扩展发出的请求
worker.on("console", (m) => { const t = m.text(); if (t.includes("请求失败") || t.includes("语音识别") || t.includes("HTTP")) console.log("扩展日志:", t.slice(0, 200)); });
await p.click("[data-lumeo-toggle-session]");
await p.waitForTimeout(30000);
const errs = await worker.evaluate(async () => {
  const g = await chrome.storage.local.get(["lumeoTimings"]);
  return (g.lumeoTimings || []).slice(0, 12);
});
console.log("步骤:", JSON.stringify(errs));
await ctx.close();
