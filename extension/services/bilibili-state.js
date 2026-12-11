(() => {
  "use strict";

  // Publish the ids of the video the page is showing, for the content
  // script to read.
  //
  // The content script runs in the extension's own isolated world, and a
  // page's globals are not visible there: window.__INITIAL_STATE__ is
  // undefined even though the page set it, and a script the content script
  // adds to the document runs in the page's world, so it cannot see it
  // either. Only code that runs in the page's world can.
  //
  // So this file is injected into the main world and copies what it finds
  // onto the document, where the content script can read it.
  //
  // The values are put on an element rather than on a global, because a
  // global would collide with the page's own names.

  if (window.__lumeoBilibiliIds) return;

  function publish(ids) {
    if (!ids || !ids.aid || !ids.cid) return;
    const previous = window.__lumeoBilibiliIds;
    if (previous && previous.aid === ids.aid && previous.cid === ids.cid) return;
    window.__lumeoBilibiliIds = ids;
    try {
      let holder = document.getElementById("lumeo-bilibili-ids");
      if (!holder) {
        holder = document.createElement("div");
        holder.id = "lumeo-bilibili-ids";
        holder.style.display = "none";
        (document.body || document.documentElement).appendChild(holder);
      }
      holder.setAttribute("data-aid", String(ids.aid));
      holder.setAttribute("data-cid", String(ids.cid));
    } catch {
      // The attribute holder is a convenience; the global above is enough.
    }
  }

  function read() {
    const state = window.__INITIAL_STATE__ || window.__PLAYER_STATE__;
    if (!state) return null;
    let aid = state.aid || (state.videoData && state.videoData.aid) || null;
    let cid = state.cid || (state.videoData && state.videoData.cid) || null;

    // A multi-part video has one cid per part, and the URL says which one
    // is open.
    const pages = state.videoData && state.videoData.pages;
    if (Array.isArray(pages) && pages.length) {
      const pageParam = new URL(location.href).searchParams.get("p");
      const index = Math.max(1, Number(pageParam || 1)) - 1;
      cid = (pages[index] && pages[index].cid) || (pages[0] && pages[0].cid) || cid;
    }
    if (!aid || !cid) return null;
    return { aid: String(aid), cid: String(cid) };
  }

  // The page sets its state while it parses, so the first attempts can find
  // nothing.
  //
  // The page also replaces its state when it moves to another video without
  // a reload, and Bilibili is a single page application: the tab stays
  // open and the video under the player changes. So the reading never
  // stops. It costs a read every quarter of a second, and it is what keeps
  // the ids from being the ones of the video that was open before.
  let lastSeen = null;
  setInterval(() => {
    const ids = read();
    if (!ids) return;
    if (lastSeen && lastSeen.aid === ids.aid && lastSeen.cid === ids.cid) return;
    lastSeen = ids;
    publish(ids);
  }, 250);
})();
