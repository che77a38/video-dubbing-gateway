import { chromium } from "playwright";
// 连到已经在跑的 Chrome：用它的调试端口（需要启动时带 --remote-debugging-port）
const b = await chromium.connectOverCDP("http://127.0.0.1:9444");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
await p.goto("chrome://extensions/");
await p.waitForTimeout(1500);
const items = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
  const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
  return Array.from(arr).map((it) => ({ id: it.id, name: it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?" }));
});
console.log("  Chrome 看到的扩展:", JSON.stringify(items));
await p.close(); await b.close();
