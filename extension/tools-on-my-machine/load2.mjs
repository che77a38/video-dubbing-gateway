import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
const cdp = await ctx.newCDPSession(p);
try {
  const r = await cdp.send("Extensions.loadUnpacked", {
    path: "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome",
  });
  console.log("  ✓ Extensions.loadUnpacked:", JSON.stringify(r));
} catch (e) {
  console.log("  ✗ 失败:", String(e).split("\n")[0]);
}
await p.waitForTimeout(1500);
const items = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
  const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
  return Array.from(arr).map((it) => it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?");
});
console.log("  扩展页看到:", JSON.stringify(items));
await p.close(); await b.close();
