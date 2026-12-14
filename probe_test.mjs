// See which address the extension picks when there are two.
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWithFreshExtension } from "/tmp/vdg/scripts/reload_extension.mjs";
const EXT = "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome";
const USER_DIR = path.join(os.homedir(), "Library/Application Support/Google/Chrome/Default");
const ctx = await startWithFreshExtension(USER_DIR, EXT, { contextOptions: { headless: false } });
let worker = ctx.serviceWorkers()[0];
for (let i = 0; i < 40 && !worker; i++) await new Promise((r) => setTimeout(r, 250));
// 两个地址：公网隧道 和 一个不存在的（会很快失败？不，会超时）
await worker.evaluate(async () => {
  await chrome.storage.local.set({
    tier: "standard", targetLanguage: "zh", dubProvider: "self-hosted-gateway",
    gatewayBaseUrl: "https://voice.lingzixv.site/v1",
    gatewayFallbackBaseUrl: "http://192.168.31.188:8000/v1",
    gatewayToken: "c2717462bc7265df2e886e5d89495344c8aeb50c1c91c331f539aaa8644a7bc3",
    standardVoice: "zh_female_1",
  });
});
// 触发一次请求，看 background 选了哪个地址
// 在页面上发一条消息给 background（模拟 content script 的做法）
const p = await ctx.newPage();
await p.goto("https://www.bilibili.com/", { waitUntil: "domcontentloaded", timeout: 60000 });
await p.waitForTimeout(2000);
const t0 = Date.now();
const out = await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => String(t.url || "").includes("bilibili"));
  const res = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: "ISOLATED",
    func: () => new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: "gatewayFetch", url: "https://voice.lingzixv.site/v1/voices", method: "GET" }, (reply) => resolve(reply));
    }),
  });
  return res[0]?.result;
});
console.log("网关请求:", JSON.stringify(out).slice(0, 140), "| 耗时", Date.now() - t0, "ms");
await ctx.close();
