import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
await p.goto("chrome://extensions/");
await p.waitForTimeout(2000);
// 找到开发者模式的开关，在 shadow DOM 里
const info = await p.evaluate(() => {
  const mgr = document.querySelector("extensions-manager");
  const toolbar = mgr?.shadowRoot?.querySelector("extensions-toolbar");
  const devToggle = toolbar?.shadowRoot?.querySelector("#devMode");
  if (!devToggle) return { found: false, ids: Object.keys(toolbar?.shadowRoot || {}) };
  const r = devToggle.getBoundingClientRect();
  return { found: true, x: r.x + r.width / 2, y: r.y + r.height / 2, checked: devToggle.checked };
});
console.log("  开关:", JSON.stringify(info));
if (info.found) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: info.x, y: info.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: info.x, y: info.y, button: "left", clickCount: 1 });
  await p.waitForTimeout(1500);
  const after = await p.evaluate(() => {
    const mgr = document.querySelector("extensions-manager");
    const toolbar = mgr?.shadowRoot?.querySelector("extensions-toolbar");
    const t = toolbar?.shadowRoot?.querySelector("#devMode");
    return { checked: t?.checked };
  });
  console.log("  点之后:", JSON.stringify(after));
}
await p.close(); await b.close();
