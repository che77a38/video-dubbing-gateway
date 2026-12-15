import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9555");
const ver = await (await fetch("http://127.0.0.1:9555/json/version")).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
function send(method, params = {}) {
  return new Promise((resolve) => {
    const myId = ++id;
    pending.set(myId, resolve);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
}
await new Promise((r) => ws.addEventListener("open", r));
const r = await send("Extensions.loadUnpacked", { path: "/Users/zeroko/Documents/草稿/lumeo-selfhost/lumeo/dist/chrome" });
console.log("  结果:", JSON.stringify(r).slice(0, 400));
ws.close();
await b.close();
