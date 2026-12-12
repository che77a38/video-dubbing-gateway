/**
 * Can a page on one origin actually read the gateway's answer?
 *
 * The header being present is not the same as the browser letting the page
 * read the response. This serves a page over http on one port and has it
 * fetch the gateway on another, which is a different origin, and then
 * reports what came back.
 *
 * Before the gateway sent the header, the request went out, the server
 * answered 200, and the page waited forever without an error. That reads
 * as a network fault rather than what it is, so this checks the thing
 * that actually matters: whether the answer arrives.
 *
 *   node scripts/cors_browser_check.mjs
 *
 * The gateway comes from GATEWAY_URL and the token from GATEWAY_TOKEN:
 *
 *   GATEWAY_URL=http://192.168.31.188:8000 GATEWAY_TOKEN=<token> \
 *     node scripts/cors_browser_check.mjs
 *
 * The expected answer is {"ok":true,"status":200,...}. A timeout means the
 * page never got an answer, which is what a missing header looks like.
 */

import http from "node:http";
import { chromium } from "playwright";

const GATEWAY = (process.env.GATEWAY_URL || "http://127.0.0.1:8000").replace(/\/v1\/?$/, "");
const TOKEN = process.env.GATEWAY_TOKEN || "";

const PAGE = `<!doctype html>
<html><body><pre id="out">running</pre>
<script>
(async () => {
  const out = document.getElementById('out');
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const res = await fetch('${GATEWAY}/v1/voices', {
      headers: { Authorization: 'Bearer ${TOKEN}' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await res.json();
    out.textContent = JSON.stringify({
      ok: true, status: res.status, ms: Date.now() - started,
      voices: (data.voices || []).length,
    });
  } catch (err) {
    out.textContent = JSON.stringify({
      ok: false, error: String(err), ms: Date.now() - started,
    });
  }
})();
</script></body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(PAGE);
});
await new Promise((r) => server.listen(8478, "127.0.0.1", r));

console.log("gateway :", GATEWAY);
console.log("page    : http://127.0.0.1:8478/  (a different origin)");
console.log();

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("http://127.0.0.1:8478/", { waitUntil: "load" });
try {
  await page.waitForFunction(
    () => document.getElementById("out").textContent !== "running",
    { timeout: 30000 },
  );
  console.log("  result:", await page.innerText("#out"));
} catch {
  console.log("  result: TIMED OUT - the page never got an answer.");
  console.log("          That is what a missing access-control-allow-origin looks like.");
}
await browser.close();
server.close();
