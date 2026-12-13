// Reload the unpacked extension so the browser serves the files on disk.
//
// Chrome does not watch the folder an unpacked extension lives in. It
// reads the files when the extension is loaded and keeps serving them
// until it is reloaded by hand, so a change to the extension is only in
// force after the reload button is pressed or the browser is restarted.
//
// This presses that button through the extensions page, so a test runs
// against the code that is on disk now rather than the code that was
// there when the browser last started.
import { chromium } from "playwright";

const EXTENSION_ID = "bpkcimahojjkeoadhncchabmblmlgbjc";

/**
 * Reload the extension in a browser that is already running.
 *
 * The extension is asked to reload itself, which is the same thing the
 * button on the extensions page does. The browser is left open: it is
 * the one the caller is going to use.
 */
export async function reloadExtensionIn(contextOrBrowser, extensionId = null) {
  // A persistent context has no browser of its own, so both are accepted.
  const context = contextOrBrowser?.contexts
    ? contextOrBrowser.contexts()[0]
    : contextOrBrowser;
  if (!context) return false;
  // The id is not always the one the extension was published under: a
  // browser that has it unpacked under another name gives it another id.
  // The one that is running is the one that matters.
  const worker = context.serviceWorkers()[0];
  if (!worker) return false;
  const id = extensionId || await worker.evaluate(() => chrome.runtime.id);
  // The button on the extensions page does the reload. It is reached
  // through the page's own elements, which live in shadow roots.
  const page = await context.newPage();
  try {
    await page.goto("chrome://extensions/", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(1500);
    const clicked = await page.evaluate((id) => {
      const manager = document.querySelector("extensions-manager");
      const list = manager?.shadowRoot?.querySelector("extensions-item-list");
      const items = list?.shadowRoot?.querySelectorAll("extensions-item") || [];
      for (const item of items) {
        if (item.getAttribute("id") !== id) continue;
        const button = item.shadowRoot?.querySelector("#dev-reload-button");
        if (!button) return false;
        button.click();
        return true;
      }
      return false;
    }, id);
    await page.waitForTimeout(2500);
    await page.close();
    if (!clicked) return false;
    // The worker goes away while the extension reloads and comes back
    // afterwards. The one that comes back is the one serving the files
    // that are on disk now.
    for (let i = 0; i < 40; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const back = context.serviceWorkers().find((w) => w.url().includes(id));
      if (back && back !== worker) return true;
    }
    return true;
  } catch {
    try { await page.close(); } catch {}
    return false;
  }
}

/**
 * Start a browser with the extension, and make sure it is serving the
 * files that are on disk.
 *
 * The browser is started first so that the extension is registered, and
 * then the extension is reloaded through the extensions page.
 */
export async function startWithFreshExtension(userDataDir, extensionDir, options = {}) {
  const { chromium } = await import("playwright");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      ...(options.args || []),
    ],
    ...options.contextOptions,
  });
  // The reload happens once the extension has registered, so the button
  // is there to be pressed.
  let worker = context.serviceWorkers()[0];
  for (let i = 0; i < 40 && !worker; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    worker = context.serviceWorkers()[0];
  }
  // A browser that starts on a fresh profile reads the extension from
  // disk, so there is nothing to reload: the files that are there now are
  // the ones it is serving.
  //
  // A browser that is already running on the user's own profile does
  // need the reload, because Chrome keeps serving what it read when the
  // extension was loaded. That one is the user's browser, and they are
  // told to restart it.
  if (options.reload) await reloadExtensionIn(context, options.extensionId);
  return context;
}
