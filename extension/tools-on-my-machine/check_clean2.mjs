import { chromium } from "playwright";
import fs from "node:fs";
const COPY = "/tmp/chrome-clean-test2";
fs.rmSync(COPY, { recursive: true, force: true });
fs.mkdirSync(COPY + "/Default", { recursive: true });
// 开发者模式的正确位置是 extensions.ui.developer_mode
fs.writeFileSync(COPY + "/Default/Preferences", JSON.stringify({
  extensions: { ui: { developer_mode: true } },
}));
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
console.log("  developer_mode=true + --load-extension:", JSON.stringify(items));
await ctx.close();
