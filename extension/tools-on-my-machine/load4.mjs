import { chromium } from "playwright";
import WebSocket from "ws";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
// 直连 browser target（不是 page target）
const ver = await (await fetch("http://127.0.0.1:9555/json/version")).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
let id = 0;
const pending = new Map();
ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
function send(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const myId = ++id;
    pending.set(myId, resolve);
    ws.send(JSON.stringify({ id: myId, method, params, sessionId }));
  });
}
await new Promise((r) => ws.on("open", r));
const r = await send("Extensions.loadUnpacked", { path: "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome" });
console.log("  Extensions.loadUnpacked:", JSON.stringify(r).slice(0, 300));
ws.close();
await b.close();
