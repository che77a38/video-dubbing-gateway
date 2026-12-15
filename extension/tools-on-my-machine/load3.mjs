import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
const ctx = b.contexts()[0];
const p = await ctx.newPage();
const cdp = await ctx.newCDPSession(p);
for (const [cmd, args] of [["Extensions.getExtensions", {}], ["Extensions.loadUnpacked", { path: "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome" }]]) {
  try {
    const r = await cdp.send(cmd, args);
    console.log(`  ✓ ${cmd}:`, JSON.stringify(r).slice(0, 300));
  } catch (e) {
    console.log(`  ✗ ${cmd}:`, String(e).split("\n")[0]);
  }
}
await p.close(); await b.close();
