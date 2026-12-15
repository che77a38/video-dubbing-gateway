import { chromium } from "playwright";
// 用一个副本目录（Chrome 不让默认目录开调试口）
import fs from "node:fs";
const USER = "/Users/zeroko/Library/Application Support/Google/Chrome";
const COPY = "/tmp/chrome-cdp";
fs.rmSync(COPY, { recursive: true, force: true });
fs.cpSync(USER, COPY, { recursive: true, dereference: true });
const ctx = await chromium.launchPersistentContext(COPY, {
  headless: false,
  args: [
    `--disable-extensions-except=/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome`,
    `--load-extension=/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome`,
  ],
});
const p = await ctx.newPage();
await p.goto("chrome://extensions/");
await p.waitForTimeout(2000);
const items = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
  const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
  return Array.from(arr).map((it) => ({ id: it.id, name: it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?" }));
});
console.log("  副本里 Chrome 看到的扩展:", JSON.stringify(items));
await ctx.close();
