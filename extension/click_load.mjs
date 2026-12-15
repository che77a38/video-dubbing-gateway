import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
await p.goto("chrome://extensions/");
await p.waitForTimeout(2000);
const info = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const toolbar = mgr?.shadowRoot?.querySelector("extensions-toolbar");
  const btns = toolbar?.shadowRoot?.querySelectorAll("cr-button, cr-icon-button") || [];
  const list = Array.from(btns).map((b) => ({ id: b.id, text: (b.textContent || "").trim(), hidden: b.hidden }));
  const load = Array.from(btns).find((b) => b.id === "loadUnpacked" || /加载未打包|loadUnpacked/i.test(b.textContent || b.id || ""));
  if (!load) return { found: false, list };
  const r = load.getBoundingClientRect();
  return { found: true, x: r.x + r.width / 2, y: r.y + r.height / 2, list };
});
console.log("  按钮:", JSON.stringify(info.list));
if (info.found) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: info.x, y: info.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: info.x, y: info.y, button: "left", clickCount: 1 });
  console.log("  已点击「加载已解压的扩展程序」");
}
await p.waitForTimeout(2500);
await p.close(); await b.close();
