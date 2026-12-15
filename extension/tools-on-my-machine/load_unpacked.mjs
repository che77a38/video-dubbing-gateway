import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
try {
  const res = await p.context().newCDPSession(p);
  const r = await res.send("Extensions.loadUnpacked", {
    path: "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome",
  });
  console.log("  Extensions.loadUnpacked 结果:", JSON.stringify(r));
} catch (e) {
  console.log("  失败了:", String(e).split("\n")[0]);
}
await p.goto("chrome://extensions/");
await p.waitForTimeout(2000);
const items = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
  const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
  return Array.from(arr).map((it) => ({ id: it.id, name: it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?" }));
});
console.log("  现在看到的扩展:", JSON.stringify(items));
await p.close(); await b.close();
