import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9333");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
await p.goto("chrome://extensions/");
await p.waitForTimeout(1500);
const items = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
  const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
  return Array.from(arr).map((it) => ({
    id: it.id,
    name: it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?",
    desc: it.shadowRoot?.querySelector("#description")?.textContent?.trim() || "",
  }));
});
console.log("  拷贝的 profile 里 Chrome 看到的扩展数:", items.length);
for (const it of items) console.log("   ", it.id.slice(0,20), "|", it.name, "|", it.desc.slice(0,40));
await p.close();
await b.close();
