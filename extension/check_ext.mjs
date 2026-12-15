// 连到已经在跑的 Chrome（用它的调试端口）
import { chromium } from "playwright";
const PORT = process.env.CDP_PORT || "9222";
try {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const ctx = b.contexts()[0];
  const p = await ctx.newPage();
  await p.goto("chrome://extensions/");
  await p.waitForTimeout(1200);
  const items = await p.evaluate(() => {
    const mgr = document.querySelector("extensions-manager");
    const list = mgr?.shadowRoot?.querySelector("extensions-item-list");
    const arr = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
    return Array.from(arr).map((it) => ({
      id: it.id,
      name: it.shadowRoot?.querySelector("#name")?.textContent?.trim() || "?",
    }));
  });
  console.log("  运行中的 Chrome 看到的扩展:", JSON.stringify(items));
  await p.close();
  await b.close();
} catch (e) {
  console.log("  连不上:", String(e).split("\n")[0]);
}
