import { chromium } from "playwright";
import fs from "node:fs";
const USER = "/Users/zeroko/Library/Application Support/Google/Chrome";
const COPY = "/tmp/chrome-ui-check";
fs.rmSync(COPY, { recursive: true, force: true });
fs.cpSync(USER, COPY, { recursive: true, dereference: true });
const ctx = await chromium.launchPersistentContext(COPY, {
  headless: false,
  args: [`--load-extension=/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome`],
});
const p = await ctx.newPage();
await p.goto("chrome://extensions/");
await p.waitForTimeout(2000);
const items = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
  const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
  return Array.from(arr).map((it) => it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?");
});
console.log("  你的 profile（副本）+ --load-extension 看到的扩展:", JSON.stringify(items));
await ctx.close();
