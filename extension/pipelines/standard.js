(() => {
  "use strict";

  if (window.LumeoStandardPipeline?.__loaded) return;

  // The size of a chunk of video.
  //
  // A chunk has to be long enough that a sentence is not cut in half: the
  // recogniser only sees what is in the chunk, so a sentence that falls on
  // the boundary comes back in pieces. It also has to be short enough that
  // the recogniser still reads it well: a chunk of twelve seconds of
  // speech comes back as a jumble, and the line that was cut in half is
  // only one of the problems.
  // The size of a chunk of video.
  //
  // A chunk has to be long enough that the dubbing keeps up with it: a
  // chunk that is produced faster than it can be recognised, translated
  // and spoken leaves a queue that only grows, and the lines then come
  // out late and unevenly.
  //
  // Ten seconds of sound takes about eleven seconds to go through the
  // pipeline, so a chunk of nine seconds of video, which is eleven seconds
  // of sound while the picture is being held back, is the smallest that
  // does not fall behind.
  const DEFAULT_CHUNK_MS = 9000;
  // The first chunk of a session is shorter than the rest. The picture is
  // held back until the dub has spoken once, so a short first chunk is
  // what gets the first line on the screen.
  const FIRST_CHUNK_MS = 2000;

  // How much of a chunk is recorded again in the next one.
  //
  // The recogniser only sees what is in the chunk, so a sentence that
  // falls on the boundary comes back in pieces, and a word may be cut in
  // half. Recording a second of the chunk again in the one that follows
  // gives the recogniser the context it was missing.
  //
  // A second is enough: it covers the longest word in a language that is
  // written without spaces, which is two or three characters and well
  // under half a second at any normal speed.
  const OVERLAP_SECONDS = 1;
  // Kyma serves exact model ids only; the Gemini model chosen for direct
  // Gemini translation is not a Kyma id.
  const KYMA_TRANSLATE_MODEL = "gemini-3.5-flash-lite";
  // Self-hosted gateway defaults. The gateway rewrites the model id on the
  // way to the provider, so any placeholder works here.
  const DEFAULT_GATEWAY_BASE = "http://127.0.0.1:8000/v1";
  const DEFAULT_GATEWAY_TRANSLATE_MODEL = "gemini-3.5-flash-lite";
  const DEFAULT_GATEWAY_SPEECH_MODEL = "minimax-speech-turbo";
  const DEFAULT_GATEWAY_STT_MODEL = "whisper-v3-turbo";
  const MIN_CHUNK_BYTES = 2000;
  const RECORDER_MIMES = Object.freeze([
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ]);

  // Should the audio be encoded before it is sent?
  //
  // The recogniser reads Opus and WAV the same way and gives the same
  // answer, but Opus is about ten times smaller, and a link that is not
  // fast - a tunnel - charges for every byte. So it is on by default, and
  // a setting turns it off for the times when something on the way
  // refuses to read it.
  function prefersCompressedAudio(context = {}) {
    const settings = context.getSettings?.() || context.settings || {};
    const value = settings.compressAudio;
    if (value === false || value === "0" || value === "off") return false;
    return true;
  }

  /**
   * Where the cut falls, measured in the sound of the next chunk.
   *
   * The next chunk begins with the tail of this one, so the end of this
   * chunk is the length of that tail. It is the same every time, because
   * the tail is a length and not a word.
   */
  function boundaryOnTheClock(blob) {
    const tailMs = Number(blob?.__lumeoTailMs) || 0;
    return tailMs > 0 ? tailMs : 0;
  }

  function pickRecorderMime(audioUtils = window.LumeoAudioUtils) {
    return audioUtils?.pickRecorderMime?.(RECORDER_MIMES) || "";
  }

  /**
   * Whether a line carries something worth speaking.
   *
   * A chunk of silence comes back as a row of dots or a question mark with
   * nothing around it. Translating such a line puts an ellipsis on the
   * screen and a pause in the voice, which is noise rather than speech.
   */
  /**
   * Find where the text of a chunk repeats what the chunk before it ended
   * with, and return the place the new text starts.
   *
   * The chunk begins with the last second of the one before it, so the
   * words in that part were already said. The two texts are compared by
   * their words, so a language that is written without spaces is handled
   * the same way as one that is written with them.
   *
   * The longest repetition that can be found is the one that is used: a
   * shorter match would leave part of the repetition behind, and a longer
   * one would take away words that were never said twice.
   */
  /**
   * Find where the text of a chunk starts repeating what the chunk before
   * it ended with, and return the place the new text starts.
   *
   * Two things are taken off the front:
   *
   *   The words that were said twice. The new text starts with what the
   *   old one ended with, and the longest repetition that can be found is
   *   the one that is taken off.
   *
   *   The remains of a word that was cut in half. The recogniser reads
   *   what is left of it as a word of its own, and it is at the front of
   *   the chunk because that is where the cut was. It is recognised by
   *   being the end of one of the words the chunk before it ended with:
   *   "yummy" cut in half can be read as "ed", and the "ed" is the tail
   *   of the "yummy".
   */
  function findRepeatedHead(text, previous) {
    const head = String(text || "");
    const before = String(previous || "");
    if (!head || !before) return 0;
    const headWords = head.split(/\s+/).filter(Boolean);
    const beforeWords = before.split(/\s+/).filter(Boolean);
    if (!headWords.length || !beforeWords.length) return 0;
    // The repetition is a second of speech, so it is short. Looking at
    // the last few words of the earlier chunk covers it.
    const lookBack = Math.min(beforeWords.length, 12);
    for (let count = Math.min(lookBack, headWords.length); count >= 1; count -= 1) {
      const tail = beforeWords.slice(beforeWords.length - count);
      const start = headWords.slice(0, count);
      // The words are compared without regard to their case: the same
      // words are recognised the same way both times, but a capital
      // letter at the start of a sentence is not a different word.
      const same = tail.every((word, i) => word.toLowerCase() === start[i].toLowerCase());
      if (same) {
        // The place in the text where the new words start.
        const joined = headWords.slice(0, count).join(" ");
        return joined.length;
      }
    }
    return 0;
  }

  /**
   * Find how many words at the front of a text are the remains of a word
   * that was cut in half.
   *
   * The recogniser reads the end of a cut word as a word of its own. The
   * word is at the front of the text, because that is where the cut was,
   * and it is the tail of one of the words the text before it ended with.
   */
  function findBrokenWordHead(text, previous) {
    const head = String(text || "");
    const before = String(previous || "");
    if (!head || !before) return 0;
    const headWords = head.split(/\s+/).filter(Boolean);
    const beforeWords = before.split(/\s+/).filter(Boolean);
    if (!headWords.length || !beforeWords.length) return 0;
    const lookBack = Math.min(beforeWords.length, 12);
    for (let count = 1; count <= Math.min(lookBack, headWords.length); count += 1) {
      const candidate = headWords.slice(0, count).join("").toLowerCase();
      if (candidate.length < 2) continue;
      // The remains of a cut word are the tail of a word that was there
      // before: "ed" is the tail of "yummy".
      const found = beforeWords
        .slice(beforeWords.length - lookBack)
        .some((word) => {
          const clean = word.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
          return clean.length > candidate.length && clean.endsWith(candidate);
        });
      if (found) return headWords.slice(0, count).join(" ").length;
    }
    return 0;
  }

  function isSpeakableText(text) {
    const value = String(text || "").trim();
    if (!value) return false;
    return /[\p{L}\p{N}]/u.test(value);
  }

  // Record how long each step of a chunk took.
  //
  // The time between a step being sent and its answer arriving is the
  // part that is not the browser's doing: it is the network and the
  // gateway. Keeping the steps apart says where the waiting is, so the
  // slow part can be found instead of guessed at.
  function markStep(sessionRef, step, extra) {
    if (!sessionRef) return;
    sessionRef.timings = sessionRef.timings || [];
    sessionRef.timings.push({ step, at: Date.now(), ...(extra || {}) });
    if (sessionRef.timings.length > 200) sessionRef.timings.splice(0, sessionRef.timings.length - 200);
    // The timings are also written to the extension's storage, so a test
    // running outside the browser can read them without reaching into the
    // page.
    try {
      if (typeof chrome !== "undefined" && chrome.storage?.local) {
        chrome.storage.local.set({ lumeoTimings: sessionRef.timings.slice(-120) });
      }
    } catch {}
  }

  function shouldProcessChunk(sessionRef, activeSession, pageToken, blob) {
    if (sessionRef !== activeSession) return false;
    if (sessionRef?.token !== pageToken) return false;
    return Number(blob?.size || 0) >= MIN_CHUNK_BYTES;
  }

  const MAX_READY_CHUNKS = 3;
  const MAX_WAIT_MS = 2200;
  const DRAIN_TICK_MS = 250;
  // Playback is anchored to the source video clock, not to a free-running
  // queue. These caps keep a late line intelligible while still letting it
  // catch up instead of drifting one chunk further behind every time.
  const MAX_FIT_RATE = 1.1;
  const MAX_CATCHUP_RATE = 1.6;
  // A chunk can only start after STT + translation + TTS finish, which is
  // normally a couple of seconds after its recorded slot. Allow more than one
  // full chunk of lateness before treating it as a backlog spike and dropping
  // it; otherwise a normal processing delay would mute the whole dub.
  const LATE_GRACE_SECONDS = 5.5;

  // --------------------------------------------------------------------------
  // Buffered mode
  // --------------------------------------------------------------------------
  //
  // The gateway needs STT (~2s) + translate (~3s) + TTS (~3s) before a chunk
  // can speak, so a 5s chunk is always several seconds late by the time its
  // audio lands. Anchoring the dub to the video clock therefore throws every
  // chunk away as "expired" and the user hears nothing at all.
  //
  // Buffered mode inverts the relationship: the dub is the master clock and
  // the *picture* is held back. The video is paused while the pipeline fills a
  // buffer, then it is played back in step with the dub, so a line always
  // lands on the frame it belongs to. The price is a startup pause and a
  // constant offset between the wall clock and the video clock.
  //
  // Buffer depth is expressed in chunks: 3 chunks of 5s absorbs the ~11s
  // round trip with room to spare.
  const BUFFER_TARGET_CHUNKS = 3;
  // How far the dub may run ahead of the picture before the picture is
  // released. Measured in seconds of video time.
  const BUFFER_LEAD_SECONDS = 1.0;

  // The picture is held back by crawling. Chrome refuses a playback rate
  // below 0.0625 and throws when one is asked for, so the rate the
  // browser accepts is used and the request is routed through the shared
  // helper that keeps it inside the supported range.
  const PICTURE_HOLD_RATE = 0.0625;
  // How many chunks in a row may fail before the picture is held still.
  const FAILED_CHUNKS_BEFORE_HOLDING = 3;

  // While the buffer is still being filled the picture is slowed down
  // rather than stopped. It has to move, because a picture that stands
  // still gives the recorder silence, and silence is not a chunk that can
  // be recognised. Crawling at the slowest rate the browser allows would
  // stretch five seconds of video into a minute of wall clock, and the
  // first line would arrive long after the viewer gave up waiting. This
  // rate keeps the picture moving briskly enough for the recording to
  // hold a whole sentence, while still holding it back.
  const PICTURE_BUILD_RATE = 0.8;
  // The picture never runs faster than this to catch up, so the viewer does
  // not see a lurch.
  const MAX_VIDEO_CATCHUP_RATE = 1.05;
  // Below this many buffered chunks the picture stays paused.
  const MIN_BUFFER_CHUNKS = 2;

  function clearDrainTimer(state) {
    if (!state?.drainTimer) return;
    try { clearTimeout(state.drainTimer); } catch {}
    state.drainTimer = null;
  }

  // --------------------------------------------------------------------------
  // Buffered playback controller
  // --------------------------------------------------------------------------
  //
  // The controller owns three pieces of state:
  //
  //   buffered    how many chunks have finished processing and are waiting
  //   dubClock    seconds of video time the dub has already spoken
  //   released    whether the picture has been let go yet
  //
  // It makes one decision on every tick: should the picture move, and if so
  // at what rate? The rule is simple — the picture may only advance while the
  // dub stays ahead of it, and it must never advance faster than the dub is
  // being consumed, or the two drift apart again.

  // Buffered mode is opt-in per session and can be turned off by the user
  // (or by a setting) at any time. When it is off the pipeline behaves exactly
  // as before: the dub follows the picture and late chunks are dropped.
  function isBufferedMode(sessionRef, context = {}) {
    const settings = context.getSettings?.() || {};
    if (settings.bufferedPlayback === false) return false;
    if (sessionRef?.bufferedMode === false) return false;
    return true;
  }

  /**
   * Whether the picture is being held back by the buffer.
   *
   * The buffer pauses the video so the dub keeps its lead. That pause is
   * the extension's own doing, and the recording must go on through it.
   */
  function isHeldBackByBuffer(sessionRef) {
    // The state is asked for rather than read, because it is made on
    // demand: the first turn of the recording loop runs before the buffer
    // has looked at the session, and the picture is paused by then.
    if (!sessionRef) return false;
    const state = getBufferState(sessionRef);
    // Once the picture has been released the buffer only slows it down, so
    // a pause after that is the viewer's.
    return !state.released;
  }

  /**
   * Whether the picture is being held still.
   *
   * The picture is held at the slowest rate the browser accepts while the
   * dub catches up with it. The sound keeps coming out at its own speed
   * while the picture barely moves, so what is being recorded belongs to a
   * moment the picture has not reached yet.
   */
  function isPictureHeldStill(sessionRef) {
    const state = getBufferState(sessionRef);
    if (!state) return false;
    if (state.holding === true) return true;
    // The decision is made on a timer of its own, so the flag may not
    // have been set yet. The rate is the same thing seen from the other
    // side: the picture is at its slowest when it is being held.
    const rate = Number(sessionRef.pictureRate);
    if (Number.isFinite(rate) && rate > 0 && rate <= PICTURE_HOLD_RATE + 0.001) return true;
    return false;
  }

  function getBufferState(sessionRef) {
    if (!sessionRef.bufferState) {
      sessionRef.bufferState = {
        buffered: 0,
        dubClock: 0,
        released: false,
        timer: null,
        targetChunks: BUFFER_TARGET_CHUNKS,
      };
    }
    return sessionRef.bufferState;
  }

  function resetBufferState(sessionRef) {
    const state = sessionRef?.bufferState;
    if (state?.timer) {
      try { clearTimeout(state.timer); } catch {}
    }
    if (sessionRef) sessionRef.bufferState = null;
  }

  // The dub speaks one chunk at a time, back to back. `dubClock` is the video
  // time the dub has reached; it only advances when a chunk actually starts
  // speaking.
  function noteDubSpoken(sessionRef, meta) {
    const state = getBufferState(sessionRef);
    const endMs = Number(meta?.sourceEndMs);
    if (Number.isFinite(endMs)) {
      state.dubClock = Math.max(state.dubClock, endMs / 1000);
    }
    state.buffered = Math.max(0, state.buffered - 1);
  }

  // The picture is released when the dub is at least BUFFER_LEAD_SECONDS
  // ahead of it. The lead is measured against the picture's own clock, so it
  // is computed where the video is known.
  function updateBufferLead(sessionRef, context = {}) {
    const state = getBufferState(sessionRef);
    const video = typeof context.getVideo === "function" ? context.getVideo() : null;
    const videoTime = Number(video?.currentTime);
    const lead = Number.isFinite(videoTime) ? state.dubClock - videoTime : state.dubClock;
    state.leadReady = lead >= BUFFER_LEAD_SECONDS;
    return state.leadReady;
  }

  function noteDubBuffered(sessionRef) {
    const state = getBufferState(sessionRef);
    state.buffered += 1;
  }

  // Decide whether the picture may run, and how fast.
  function computeBufferDecision(sessionRef, context = {}) {
    const state = getBufferState(sessionRef);
    const video = typeof context.getVideo === "function" ? context.getVideo() : null;
    const videoTime = Number(video?.currentTime);
    const hasClock = Number.isFinite(videoTime);
    const videoRate = Math.max(0.25, Number(video?.playbackRate) || 1);

    if (!state.released) {
      // The picture is still held back: release it once the buffer is deep
      // enough, or once the dub has run far enough ahead to justify moving.
      const lead = hasClock ? state.dubClock - videoTime : state.dubClock;
      state.leadReady = lead >= BUFFER_LEAD_SECONDS;
      return {
        released: false,
        // The picture is held back by crawling, not by being paused. A
        // paused video hands the recorder silence, and silence is not a
        // chunk that can be recognised and translated, so the dub could
        // never get ahead and the picture could never be released. Crawling
        // keeps the audio real while the picture barely moves.
        rate: PICTURE_BUILD_RATE,
        videoTime: hasClock ? videoTime : 0,
        dubClock: state.dubClock,
        buffered: state.buffered,
        leadReady: state.leadReady,
      };
    }

    if (!hasClock) {
      return { released: true, rate: videoRate, videoTime: 0, dubClock: state.dubClock, buffered: state.buffered };
    }

    // The picture may not outrun the dub: a line that lands on the wrong
    // frame is worse than a slow one.
    //
    // The picture is never stopped, though. A stopped picture is seen as
    // a stall, and the sound that is being held belongs to a moment the
    // picture has not reached, so it is recorded again when the picture
    // gets there: the dub would then be speaking the same stretch twice.
    //
    // Instead the picture is slowed down until the dub has caught up. It
    // is slowed to the rate the dub is actually being made at, which is
    // what keeps the two moving together.
    const lead = state.dubClock - videoTime;
    state.holding = false;
    const rate = lead <= BUFFER_LEAD_SECONDS ? PICTURE_BUILD_RATE : 1;
    return { released: true, rate, videoTime, dubClock: state.dubClock, buffered: state.buffered };
  }

  // Apply the decision to the video element.
  // The slowest rate a browser accepts. Chrome refuses anything below it
  // and throws when one is asked for, and the rate is then left alone, so
  // the picture runs on at full speed and the dub can never catch up.
  const MIN_PLAYBACK_RATE = 0.0625;

  // Set a playback rate inside the range the browser accepts.
  //
  // The shared helper does the work: it keeps the rate inside the range
  // the browser accepts, falls back to the slowest rate it does accept
  // when it refuses one outright, and writes down the rate that was
  // actually in force. There is only one place that does this, so the two
  // halves of the extension cannot drift apart.
  function setRate(video, rate) {
    const helper = window.LumeoAudioUtils;
    if (helper?.setPlaybackRate) return helper.setPlaybackRate(video, rate);
    if (!video) return null;
    let wanted = Number(rate);
    if (!Number.isFinite(wanted)) return null;
    wanted = Math.max(MIN_PLAYBACK_RATE, Math.min(16, wanted));
    try {
      video.playbackRate = wanted;
      return video.playbackRate;
    } catch (err) {
      try {
        video.playbackRate = MIN_PLAYBACK_RATE;
        return video.playbackRate;
      } catch (err2) {
        return null;
      }
    }
  }

  function applyBufferDecision(sessionRef, context = {}, decision = null) {
    const video = typeof context.getVideo === "function" ? context.getVideo() : null;
    if (!video) return;
    const d = decision || computeBufferDecision(sessionRef, context);
    // The rate that was asked for and the rate the browser gave back are
    // both recorded. A browser that refuses the rate leaves the picture
    // running at its own speed, which is the failure that hides: the
    // dubbing still works, so nothing else goes wrong.
    try {
      // A rate of zero means the picture is to hold still. It cannot be
      // asked for: the browser accepts nothing that slow, so the slowest
      // rate it does accept is used instead. What is written down is the
      // rate that was actually wanted, so a rate that was not taken shows
      // up as a difference.
      // The rate that was decided on is the rate that is asked for.
      //
      // A rate of zero would mean the picture is to hold still, and it
      // cannot be asked for: the browser accepts nothing that slow. But the
      // picture is never told to hold still in the first place — it is
      // slowed down instead, so it keeps moving and the sound that is
      // being held is not recorded twice.
      const wanted = d.rate > 0 ? d.rate : PICTURE_BUILD_RATE;
      sessionRef.pictureRate = wanted;
      setRate(video, wanted);
    } catch {}
    try {
      if (!d.released) {
        // The picture is held back by crawling rather than by being
        // paused: a paused video hands the recorder silence, and the dub
        // could then never get ahead to release the picture.
        if (video.paused) video.play().catch(() => {});
        return;
      }
      if (d.rate <= 0) {
        // Hold the picture still without pausing it: the browser keeps the
        // frame, and resuming later does not lose the buffered audio.
        setRate(video, PICTURE_HOLD_RATE);
      } else {
        if (video.paused) video.play().catch(() => {});
      }
    } catch {}
  }

  function scheduleBufferTick(sessionRef, context = {}) {
    const state = getBufferState(sessionRef);
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (sessionRef !== context.getActiveSession?.() || sessionRef.stopFlag) return;
      if (sessionRef.bufferState !== state) return;
      const decision = computeBufferDecision(sessionRef, context);
      applyBufferDecision(sessionRef, context, decision);
      scheduleBufferTick(sessionRef, context);
    }, DRAIN_TICK_MS);
  }

  function getDubState(sessionRef, startIndex, startMs) {
    if (!sessionRef.dubState) {
      const fallback = Number.isFinite(Number(startIndex)) ? Number(startIndex) : 0;
      const anchor = Number(startMs);
      sessionRef.dubState = {
        nextIndex: fallback,
        // Anchor the first wait window to where the chunk actually started.
        // Without this, the first post-seek chunk looks stale and is skipped.
        lastEndMs: Number.isFinite(anchor) && anchor >= 0 ? anchor : 0,
        ready: new Map(),
        skipped: 0,
        dropped: 0,
        drainTimer: null,
      };
    }
    return sessionRef.dubState;
  }

  function scheduleDrain(sessionRef, context) {
    const state = sessionRef.dubState;
    if (!state || state.drainTimer) return;
    state.drainTimer = setTimeout(() => {
      state.drainTimer = null;
      if (sessionRef !== context.getActiveSession?.() || sessionRef.stopFlag) return;
      if (sessionRef.dubState !== state) return;
      drainOrderedDub(sessionRef, context);
    }, DRAIN_TICK_MS);
  }

  function enqueueOrderedDub(sessionRef, meta, audioBuffer, context) {
    const state = getDubState(
      sessionRef,
      sessionRef.dubStartIndex ?? meta.index,
      meta.sourceStartMs,
    );
    if (meta.index < state.nextIndex) {
      state.dropped += 1;
      return;
    }
    if (state.ready.has(meta.index)) {
      state.dropped += 1;
      return;
    }
    state.ready.set(meta.index, { meta, audioBuffer, context });
    if (isBufferedMode(sessionRef, context)) {
      noteDubBuffered(sessionRef);
      scheduleBufferTick(sessionRef, context);
    }
    if (state.ready.size > MAX_READY_CHUNKS) {
      const keys = [...state.ready.keys()].sort((a, b) => a - b);
      while (keys.length > MAX_READY_CHUNKS) {
        const dropIndex = keys.pop();
        if (dropIndex === state.nextIndex) break;
        state.ready.delete(dropIndex);
        state.skipped += 1;
      }
    }
    drainOrderedDub(sessionRef, context);
  }

  function drainOrderedDub(sessionRef, context) {
    const state = sessionRef.dubState;
    if (!state) return;
    const bufferedMode = isBufferedMode(sessionRef, context);
    let progress = true;
    while (progress) {
      progress = false;
      while (!state.ready.has(state.nextIndex)) {
        if (bufferedMode) {
          // In buffered mode the picture is held back, so a missing chunk is
          // never "too late": the video has not moved past it. Keep the
          // timer alive and wait for the chunk to arrive.
          scheduleDrain(sessionRef, context);
          scheduleBufferTick(sessionRef, context);
          return;
        }
        // Wait a bounded time for the missing chunk; after that the video has
        // moved past its slot, so skip it instead of blocking later audio.
        const videoNowMs = Math.max(0, (Number(context.getVideo?.()?.currentTime) || 0) * 1000);
        const waitUntil = (state.lastEndMs || 0) + MAX_WAIT_MS;
        if (videoNowMs > waitUntil) {
          state.nextIndex += 1;
          state.skipped += 1;
          progress = true;
          continue;
        }
        // A later chunk is already buffered: keep a timer alive so the gap is
        // skipped even when no further chunk arrives to trigger drain again.
        if (state.ready.size > 0) {
          scheduleDrain(sessionRef, context);
        } else {
          clearDrainTimer(state);
        }
        return;
      }
      const item = state.ready.get(state.nextIndex);
      state.ready.delete(state.nextIndex);
      state.nextIndex += 1;
      state.lastEndMs = Number(item.meta.sourceEndMs) || state.lastEndMs;
      playDubItem(sessionRef, item.audioBuffer, item.context || context, item.meta);
      progress = true;
    }
  }

  function resetDubState(sessionRef, startIndex) {
    const state = sessionRef?.dubState;
    clearDrainTimer(state);
    clearDubTextTimers(sessionRef);
    resetBufferState(sessionRef);
    if (!sessionRef) return;
    sessionRef.dubState = null;
    sessionRef.lastScheduledDubItem = null;
    if (Number.isFinite(Number(startIndex))) {
      sessionRef.dubStartIndex = Number(startIndex);
    }
  }

  function runChunkLoop(sessionRef, options = {}) {
    const {
      getActiveSession = () => null,
      isVideoPaused = () => false,
      MediaRecorder: Recorder = window.MediaRecorder,
      BlobCtor = Blob,
      setTimeout: setTimer = setTimeout,
      processChunk = () => Promise.resolve(),
      chunkMs = DEFAULT_CHUNK_MS,
      // The chunk size while the buffer is still being filled. A short
      // chunk reaches the first line sooner, which matters because the
      // picture is held back until the dub has spoken once.
      firstChunkMs = FIRST_CHUNK_MS,
      retryPausedMs = 400,
      retryErrorMs = 1000,
      getVideoTime = () => 0,
      // The rate the picture is running at. A picture that is held back
      // covers less video time per second of wall clock.
      getVideoRate = () => 1,
      // Counts the audio that has gone into the recording, so a chunk can
      // be cut on the speech it holds rather than on the wall clock.
      createSampleCounter = null,
      // Makes a stream the recording can be written at a smaller rate on.
      compressedStreamFactory = null,
      compressedSampleRate = 16000,
      compressedBitrate = 24000,
      // The stream the recording is made from, when it was made once at the
      // start of the session.
      getCompressedStream = () => null,
      // Wall clock used to stamp chunk slots. The video clock cannot be used
      // for this in buffered mode: the picture is held back while the dub
      // catches up, so video.currentTime no longer tracks the recording.
      now = () => Date.now(),
    } = options;

    const cycle = () => {
      if (sessionRef !== getActiveSession() || sessionRef.stopFlag) return;
      // The recording waits while the picture is paused, so that a paused
      // video does not fill the buffer with silence.
      //
      // But in buffered mode the extension pauses the picture itself, to
      // hold it back until the dub is ahead. Waiting for it then would
      // wait for the very thing the recording is meant to produce: the
      // dub cannot get ahead while the recording has not started. So the
      // wait is only for a pause the viewer made.
      if (isVideoPaused() && !isHeldBackByBuffer(sessionRef)) {
        setTimer(cycle, retryPausedMs);
        return;
      }

      // The picture is held still because the dub has not caught up with
      // it yet. The recording waits for this as well: the sound being
      // held belongs to a moment the picture has not reached, and it will
      // be recorded when the picture gets there.
      //
      // Recording through the wait would make a chunk out of the sound
      // that is still being held, and that sound is eighty seconds long
      // when the picture is held at the slowest rate. Eighty seconds of
      // audio is eighty seconds to send over a link that is already slow,
      // and it holds the dub back further, so the picture is held even
      // longer.

      // The recording is made through an audio context of its own, so the
      // file can be written at a rate the recogniser can use. The track
      // straight from the video is still at the video's own rate, and the
      // recorder writes that at its fixed rate, which gives a file several
      // times larger than needed. On a slow link every byte is paid for.
      //
      // The context is made once when the session starts, so the loop
      // stays synchronous. When the browser will not do it, the track is
      // recorded as it is.
      // The picture moves at `rate`, so a chunk of video takes that many
      // seconds of audio divided by the rate.
      //
      // The rate is never taken below the slowest the browser accepts: a
      // picture held at that rate would need eighty seconds of sound for
      // five seconds of picture, and that much sound is that much to send
      // over a slow link. The recording waits for the picture instead,
      // which is what the hold is for.
      const rate = Math.max(0.0625, Number(getVideoRate()) || 1);
      const thisChunkMs = Number(sessionRef.nextChunkIndex) === 0 ? firstChunkMs : chunkMs;
      // The chunk is recorded a second longer than it is used for: the
      // extra second is what the next chunk repeats, so the recogniser
      // sees the whole sentence that falls on the boundary.
      const overlapSeconds = Number(sessionRef.nextChunkIndex) === 0 ? 0 : OVERLAP_SECONDS;
      // The sound of a chunk is the sound of the picture it stands for.
      // When the picture is held the sound is held with it, so the chunk
      // covers the picture's own time and not the wall clock.
      const held = getBufferState(sessionRef).holding === true;
      const targetSeconds = held
        ? (thisChunkMs / 1000)
        : (thisChunkMs / 1000) / rate + overlapSeconds;

      const compressed = getCompressedStream?.() || sessionRef.compressedStream || null;
      const recordStream = compressed?.stream || sessionRef.stream;
      const recordOptions = compressed
        ? { mimeType: sessionRef.recorderMime, audioBitsPerSecond: compressed.bitrate }
        : { mimeType: sessionRef.recorderMime };

      let recorder;
      try {
        recorder = new Recorder(recordStream, recordOptions);
      } catch {
        try {
          recorder = new Recorder(recordStream);
        } catch {
          setTimer(cycle, retryErrorMs);
          return;
        }
      }

      // A second recorder that is started a second before the chunk ends,
      // so it holds exactly the last second of the chunk. That second is
      // what the next chunk repeats: it gives the recogniser the context
      // it would otherwise be missing, and the words that fall on the
      // boundary come back whole.
      //
      // The two recorders read the same stream, so the tail holds the
      // audio of the chunk's own end rather than what comes after it.
      let tailRecorder = null;
      let tailStopped = false;
      let tailStarted = false;
      let mainStopped = false;
      const tailParts = [];
      if (overlapSeconds > 0) {
        try {
          tailRecorder = new Recorder(recordStream, recordOptions);
          tailRecorder.addEventListener("dataavailable", (event) => {
            if (event.data && event.data.size > 0) tailParts.push(event.data);
          });
          // The tail's own last piece arrives after it is stopped, so the
          // chunk waits for it before it is put together.
          tailRecorder.addEventListener("stop", () => {
            tailStopped = true;
            if (mainStopped) finishChunk();
          });
        } catch {
          tailRecorder = null;
        }
      }

      const chunkGeneration = Number(sessionRef.chunkGeneration) || 0;
      sessionRef.activeRecorder = recorder;
      // The counter watches the stream as it is recorded, so it knows how
      // much sound there is. It is made here, before the chunk is put
      // together, because the length of the sound is wanted then.
      const counter = createSampleCounter?.(sessionRef.stream, sessionRef.audioCtx) || null;
      const parts = [];
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data && event.data.size > 0) parts.push(event.data);
        // The recorder may be stopped before it has delivered anything, and
        // the last piece arrives after the stop. The chunk is only put
        // together once the data is in, otherwise it is lost and the next
        // one starts with nothing.
        if (recorder.state === "inactive" && !chunkFinished) finishChunk();
      });
      let chunkFinished = false;
      const finishChunk = () => {
        if (chunkFinished) return;
        // The tail is still on its way, so the chunk is not put together
        // yet: without it the next chunk has no context to repeat. A tail
        // that never started is not waited for.
        if (tailRecorder && tailStarted && !tailStopped) return;
        chunkFinished = true;
        wallNow = now();
        if (sessionRef !== getActiveSession() || sessionRef.stopFlag) return;
        // A seek bumps chunkGeneration and stops the in-flight recorder so a
        // chunk that straddles the seek boundary is discarded instead of being
        // transcribed and played at the wrong timestamp.
        if ((Number(sessionRef.chunkGeneration) || 0) !== chunkGeneration) {
          cycle();
          return;
        }
        if (parts.length) {
          const blob = new BlobCtor(parts, { type: sessionRef.recorderMime });
          const index = Number(sessionRef.nextChunkIndex) || 0;
          sessionRef.nextChunkIndex = index + 1;
          // How long the sound of this chunk is. The counter watched the
          // stream as it was recorded, so it knows how much sound there
          // is, which is not the same as how long the recording took: the
          // sound is stretched when the picture is held back.
          const heard = counter ? counter.seconds() : null;
          if (heard != null && heard > 0) blob.__lumeoAudioMs = Math.round(heard * 1000);
          // The slot is measured on the wall clock, from the moment the
          // recording started, so a held-back picture cannot shift it.
          const sourceEndMs = Math.max(
            sourceStartMs + chunkMs,
            (sessionRef.slotOriginMs || 0) + (wallNow - sessionRef.slotOriginWallMs),
          );
          blob.__lumeoChunk = {
            index,
            sourceStartMs,
            sourceEndMs,
          };
          // How much of the chunk is the repeat of the one before it, in
          // milliseconds of audio. The words in that part belong to the
          // earlier chunk.
          //
          // The repeat is a second of the *picture*, but the sound is
          // recorded at the rate the picture is playing at, so it is
          // longer than a second of sound when the picture is held back.
          // The number has to be the length of the sound, because that is
          // what the recogniser's timestamps are counted in.
          blob.__lumeoOverlapMs = Math.round((overlapSeconds / Math.max(rate, 0.0625)) * 1000);
          // How long the sound of this chunk is. The next chunk repeats
          // the tail of it, and the boundary between the two is worked out
          // from the words that were said here.
          blob.__lumeoAudioMs = Math.round(targetSeconds * 1000);
          // The tail is a second of the picture, but it is recorded at the
          // rate the picture plays at, so it is longer than a second of
          // sound when the picture is held back.
          blob.__lumeoTailMs = Math.round((overlapSeconds / Math.max(rate, 0.0625)) * 1000);
          // The last second of the chunk travels with it, so the next
          // chunk can repeat it and give the recogniser the words that
          // fall on the boundary.
          //
          // It is kept as soon as the chunk is put together, not when the
          // recognition comes back: the next chunk is recorded while this
          // one is still being recognised, and it needs the tail by then.
          if (tailParts.length) {
            blob.__lumeoTail = new BlobCtor(tailParts, { type: sessionRef.recorderMime });
            sessionRef.pendingTail = blob.__lumeoTail;
          }
          processChunk(sessionRef, blob).catch(() => {});
        }
        cycle();
      };
      recorder.addEventListener("stop", () => {
        mainStopped = true;
        // The last piece of the recording may still be on its way, so the
        // chunk is put together when the data arrives rather than here.
        setTimer(finishChunk, 120);
      });

      let sourceStartMs = 0;
      let wallNow = 0;
      let videoStartMs = 0;
      try {
        // Capture the slot start before recording begins. Reading the video
        // clock after the 5s stop put every chunk one chunk-length late.
        //
        // The slot timeline is the *recording* timeline, which advances with
        // the wall clock. The picture may be held back (buffered mode), so
        // video.currentTime is not a reliable source for these stamps.
        const videoMs = Math.max(0, Math.round((Number(getVideoTime()) || 0) * 1000));
        if (sessionRef.slotOriginMs == null) {
          sessionRef.slotOriginMs = videoMs;
          sessionRef.slotOriginWallMs = now();
        }
        wallNow = now();
        sourceStartMs = videoMs + (wallNow - sessionRef.slotOriginWallMs);
        videoStartMs = videoMs;
        recorder.start();
      } catch {
        setTimer(cycle, retryErrorMs);
        return;
      }

      // The recording is cut on the wall clock, so a chunk arrives every
      // few seconds no matter how the picture is moving.
      //
      // The chunk covers a span of *video* time, though, and the picture
      // may be crawling while the dub catches up with it. When the
      // picture is held back, a chunk of wall-clock audio covers only a
      // fraction of a chunk of video time, so the recording is stretched
      // to cover the whole video span it stands for. The recogniser then
      // hears a whole sentence instead of a fragment.
      // The recording is cut when the audio in it covers the span of video
      // the chunk stands for. The span is measured in the samples the
      // recorder has taken, not on the wall clock: the picture may change
      // speed while the recording runs, and a length worked out from the
      // rate at the start would then be wrong.
      // The recording is cut when the audio in it covers the span of video
      // the chunk stands for.
      //
      // The span is measured on the audio itself, not on the wall clock.
      // The picture may change speed while the recording runs, and a length
      // worked out from the rate at the start would then be wrong: too
      // short and the chunk holds only part of a sentence, too long and it
      // holds the speech of the next one as well.
      //
      // The audio is counted where it comes in, so the count says how much
      // speech the recording holds however slowly the picture is moving.
      // The audio in a chunk has to cover the video the chunk stands for.
      // The picture moves at `rate`, so a chunk of video takes that many
      // The first chunks are short, so the first line reaches the viewer
      // sooner; after that a chunk covers a whole sentence.
      const maxWallMs = Math.max(thisChunkMs * 4, 30_000);
      const wallStart = now();
      let pollTimer = null;
      // The tail recorder is started a second before the chunk ends, so
      // it holds the last second of the chunk and nothing else.
      const startTailIfDue = () => {
        if (!tailRecorder || tailStarted) return;
        const seconds = counter ? counter.seconds() : null;
        const elapsed = now() - wallStart;
        const left = (targetSeconds - (seconds != null ? seconds : elapsed / 1000));
        if (left <= overlapSeconds && left > -0.5) {
          tailStarted = true;
          try {
            tailRecorder.start();
          } catch {
            // The browser would not let the tail recorder start, so there
            // is no tail to wait for.
            tailStopped = true;
            tailStarted = false;
          }
        }
      };

      const cutWhenTheAudioCoversTheSpan = () => {
        const seconds = counter ? counter.seconds() : null;
        const elapsed = now() - wallStart;
        const covered = seconds != null ? seconds >= targetSeconds : elapsed >= maxWallMs;
        if (covered || elapsed >= maxWallMs) {
          startTailIfDue();
          try {
            if (recorder.state !== "inactive") recorder.stop();
          } catch {}
          // The tail recorder needs a moment of its own to hand over the
          // last second it heard.
          if (tailRecorder && tailRecorder.state !== "inactive") {
            setTimer(() => {
              try { if (tailRecorder.state !== "inactive") tailRecorder.stop(); } catch {}
            }, 250);
          }
          counter?.close?.();
          return;
        }
        startTailIfDue();
        pollTimer = setTimer(cutWhenTheAudioCoversTheSpan, 120);
      };
      pollTimer = setTimer(cutWhenTheAudioCoversTheSpan, 120);
    };

    cycle();
  }

  async function processChunk(sessionRef, blob, context = {}) {
    const activeSession = context.getActiveSession?.();
    const pageToken = context.getPageToken?.();
    if (!shouldProcessChunk(sessionRef, activeSession, pageToken, blob)) return;

    const settings = context.getSettings?.() || {};
    const kymaKey = sessionRef.kymaKey;
    const language = settings.targetLanguage || "en";
    const languageName = context.langNameByCode?.[language] || language;
    const voiceId = window.LumeoVoicePicker?.resolveStandardVoice?.(settings.standardVoice)
      || context.standardDefaultVoice || "English_magnetic_voiced_man";
    const kymaBase = context.kymaBase || DEFAULT_GATEWAY_BASE;
    const translateModel = context.translateModel || DEFAULT_GATEWAY_TRANSLATE_MODEL;
    const speechModel = context.speechModel || DEFAULT_GATEWAY_SPEECH_MODEL;
    const sttModel = context.sttModel || DEFAULT_GATEWAY_STT_MODEL;
    const audioUtils = context.audioUtils || window.LumeoAudioUtils;
    const fetchFn = context.fetch || fetch;
    //
    // One request at a time, each with a deadline, and a failed one tried
    // again.
    //
    // The gateway is reached over the public address. Three recognitions
    // at once do not all come back: one does, and the others hang until
    // they are given up on. A request that hangs would leave the panel
    // saying it is working while nothing is happening, so every request
    // has a deadline and the failure is said out loud.
    //
    // The picture is held back until the dub is ahead anyway, so the
    // dubbing keeps up on its own while the requests take their turn.
    const requestTimeoutMs = Number(context.requestTimeoutMs) > 0
      ? Number(context.requestTimeoutMs)
      : 60_000;
    const requestAttempts = Number(context.requestAttempts) > 0
      ? Number(context.requestAttempts)
      : 3;
    // How long to wait before asking again when the provider's cluster is
    // full. The wait grows with each attempt.
    const BUSY_RETRY_WAIT_MS = Number(context.busyRetryWaitMs) > 0
      ? Number(context.busyRetryWaitMs)
      : 4000;

    //
    // One request at a time per kind of request.
    //
    // The gateway does not take three recognitions at once: one comes back
    // and the others hang until they are given up on. So each kind waits
    // its turn.
    //
    // But the kinds do not wait for each other. The recognition of the
    // next chunk runs while the previous chunk is being translated, and
    // the synthesis of one runs while the next is being recognised. The
    // dubbing is a pipeline rather than one long queue, and the line
    // reaches the viewer that much sooner.
    //
    // The queue is per kind, so the queue is told which kind this is.
    const queueFor = (kind) => {
      const queues = (sessionRef.requestQueues = sessionRef.requestQueues || {});
      return (queues[kind] = queues[kind] || Promise.resolve());
    };

    const fetchWithDeadline = async (url, init, kind) => {
      // The queue hands the turn over when the request before it is done,
      // whatever happened to it.
      let release = () => {};
      const turn = new Promise((resolve) => { release = resolve; });
      const previous = queueFor(kind || "other");
      sessionRef.requestQueues[kind || "other"] = previous.then(() => turn, () => turn);

      await previous;
      try {
        let lastError = null;
        let attempt = 1;
        while (attempt <= requestAttempts) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
          const onAbort = () => controller.abort();
          sessionRef.abortController?.signal?.addEventListener?.("abort", onAbort, { once: true });
          let busy = false;
          try {
            const response = await fetchFn(url, { ...init, signal: controller.signal });
            if (response.ok) return response;
            lastError = new Error(`HTTP ${response.status}`);
            // The provider's cluster can be full for a while, and it
            // says so. That is worth waiting for: the answer comes back
            // when the load is over. A refusal because the allowance is
            // used up is not worth waiting for.
            busy = isBusyStatus(response.status);
            if (!busy && attempt >= requestAttempts) return response;
          } catch (err) {
            lastError = err;
            if (err?.name === "AbortError" && sessionRef.abortController?.signal?.aborted) throw err;
            if (attempt >= requestAttempts) throw err;
          } finally {
            clearTimeout(timer);
            sessionRef.abortController?.signal?.removeEventListener?.("abort", onAbort);
          }
          // Wait a moment before trying again: the tunnel gives up under
          // load, and a second attempt a little later often succeeds.
          //
          // When the provider's cluster is full, the wait is longer: it
          // takes a while for the load to pass, and a quick retry only
          // asks the same full cluster again.
          const wait = busy ? BUSY_RETRY_WAIT_MS * attempt : 1500 * attempt;
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        throw lastError || new Error("请求失败。");
      } finally {
        release();
      }
    };
    const FormDataCtor = context.FormData || FormData;
    const parseKymaError = context.parseKymaError || ((status, body) => ({ status, user: body || "处理管线出错" }));
    const chunkMeta = blob?.__lumeoChunk || { index: 0, sourceStartMs: 0, sourceEndMs: DEFAULT_CHUNK_MS };
    const generation = Number(sessionRef.dubGeneration) || 0;
    const isCurrent = () => sessionRef === context.getActiveSession?.()
      && sessionRef.token === context.getPageToken?.()
      && (Number(sessionRef.dubGeneration) || 0) === generation;

    let wavBlob;
    let wavName = "chunk.wav";
    try {
      // The audio is sent as it was recorded when the recorder already made
      // something the recogniser can read.
      //
      // MediaRecorder produces Opus in a WebM container: about 15 KB for five
      // seconds, where the same audio as a WAV is 160 KB. A link that is not
      // fast - a tunnel, for instance - charges for every byte, so the small
      // form is what decides whether the dubbing keeps up.
      //
      // The gateway reads Opus, MP3 and WAV the same way and gives the same
      // answer, so nothing is lost by sending the small one.
      const recorded = blob && blob.type && /opus|webm|ogg|mp3|m4a/i.test(blob.type);
      if (recorded && prefersCompressedAudio(context)) {
        wavBlob = blob;
        wavName = "chunk.webm";
      } else {
        wavBlob = await audioUtils.webmBlobToWav(blob, sessionRef.audioCtx);
      }
    } catch {
      return;
    }
    if (!isCurrent()) return;


    // How much of the chunk is the repeat of the one before it, in
    // milliseconds of audio. The words in that part belong to the earlier
    // chunk.
    const overlapMs = Number(blob?.__lumeoOverlapMs) || 0;

    // The wording of the translation request is worked out here, because
    // the gateway is asked for the translation together with the words.
    //
    // The system prompt has to stay byte-identical from one chunk to the
    // next, or the provider's prompt cache misses and the fixed part is
    // billed again every time. The previous lines change with every chunk,
    // so they belong with the sentence.
    const glossary = String(settings.translationContext || "").trim();
    const priorLines = Array.isArray(sessionRef.contextLines)
      ? sessionRef.contextLines.slice(-4)
      : [];
    const systemPrompt = [
      `You are a live dubbing translator. Translate the last line of the user's message into ${languageName}. Output ONLY that translation. No quotes, no commentary, no explanation, no labels. Do not translate or repeat the previous transcript. Preserve names, brand names, and technical terms verbatim.`,
      glossary ? `Glossary / user context: ${glossary}` : "",
    ].filter(Boolean).join("\n");
    const contextText = priorLines.length
      ? `Previous transcript (context only, do not translate it):\n${priorLines.join("\n")}`
      : "";

    const formData = new FormDataCtor();
    formData.append("file", wavBlob, wavName);
    formData.append("model", sttModel);
    formData.append("response_format", "json");
    // The words are asked for as well as the text, so the part of the
    // chunk that repeats the one before it can be told from the words
    // that belong here. A gateway that does not know the request still
    // answers with the text alone.
    // The words are asked for as well as the text, so the part of the
    // chunk that repeats the one before it can be told from the words
    // that belong here.
    //
    // A word that straddles the boundary is kept: the repeat holds all of
    // it, and the earlier chunk had only part of it, so it comes back
    // whole in this one.
    formData.append("granularity", "word");
    // The text of the whole joined together is the same for every word,
    // so a list of twenty-eight words carries it twenty-eight times. That
    // is seven parts in ten of the answer, and the answer travels over a
    // link where every byte is paid for.
    //
    // This pipeline does not read it: the gateway has already cut the
    // text at the boundary, and the words are read for their own timings.
    // So the gateway is told not to repeat it.
    formData.append("word_text", "no");
    // The gateway cuts the text at the boundary: the words that end
    // before it were said in the chunk before this one, and the words
    // that reach past it are this chunk's own.
    //
    // The cut is made on the words, so it never falls in the middle of
    // one.
    //
    // The boundary is where the last word of the chunk before this one
    // ended, when that is known. It is a place between two words, so the
    // word the cut fell in is not left over at the front of this chunk.
    // When it is not known, the boundary is the length of the repeat.
    const boundaryMs = Number(sessionRef.nextBoundaryMs) || overlapMs;
    if (overlapMs > 0) formData.append("boundary", String(boundaryMs));
    // The target language and the wording of the request, so the gateway
    // can hand the translation back with the words.
    formData.append("target_language", languageName);
    formData.append("system_prompt", systemPrompt);
    formData.append("context", contextText);

    // The tail of the previous chunk goes in front of this one.
    //
    // The recogniser only sees what it is given, so a sentence that falls
    // on the boundary comes back in pieces and a word may be cut in half.
    // The gateway joins the two before it listens, and the words that
    // straddle the boundary come back whole.
    const previousTail = sessionRef.pendingTail || null;
    if (previousTail) {
      try {
        formData.append("tail", previousTail, "tail.webm");
      } catch {}
    }

    markStep(sessionRef, "识别开始", { 字节: wavBlob?.size });
    let transcriptionResponse;
    try {
      // The words come from the endpoint that has them. When it is not
      // there, the plain one is used and the text is taken as it is.
      // The recognition and the translation are asked for together.
      //
      // On a slow link every request is paid for twice: once for the
      // handshake and once for the body. A chunk needs a recognition and
      // then a translation, and asking for them separately pays that fixed
      // cost twice for the same chunk.
      transcriptionResponse = await fetchWithDeadline(`${kymaBase}/audio/transcribe-and-translate`, {
        method: "POST",
        headers: { Authorization: "Bearer " + kymaKey },
        body: formData,
        signal: sessionRef.abortController.signal,
      }, "transcription");
    } catch (err) {
      if (!isCurrent()) return;
      if (err?.name === "AbortError" && sessionRef.abortController?.signal?.aborted) return;
      reportChunkFailure(sessionRef, context, {
        user: "语音识别服务多次重试都没有回应。用局域网地址代替公网地址会快很多。",
      });
      return;
    }
    if (!isCurrent()) return;
    if (!transcriptionResponse.ok) {
      const body = await transcriptionResponse.text().catch(() => "");
      reportChunkFailure(sessionRef, context, parseKymaError(transcriptionResponse.status, body));
      return;
    }

    const transcription = await transcriptionResponse.json().catch(() => ({}));
    markStep(sessionRef, "识别返回");

    // The chunk begins with the last second of the one before it, so the
    // words in that part belong to the earlier chunk and are dropped
    // here: they were already said then.
    //
    // A word that straddles the boundary is kept, because the repeat
    // holds all of it: the earlier chunk had only part of it, so it comes
    // back whole in this one.
    const words = Array.isArray(transcription.words) ? transcription.words : null;
    // How long the sound of this chunk is. The recogniser's timings are
    // counted in the sound, so the boundary for the next chunk is worked
    // out from this number.
    //
    // The sound is not as long as the recording took: the sound is
    // stretched when the picture is held back, so a chunk of a picture
    // that took thirteen seconds to record holds thirteen seconds of
    // sound.
    //
    // The gateway measures the sound it heard and says how long it was,
    // which is the answer that counts: it is the same sound the timings
    // are counted in.
    let soundMs = Number(transcription.duration_ms) || 0;
    if (!soundMs) {
      // The gateway did not say how long the sound was, so it is measured
      // here. The recording is decoded to find out, because the sound is
      // not as long as the recording took.
      soundMs = await audioUtils.soundLengthMs?.(blob, sessionRef.audioCtx) || 0;
    }
    if (soundMs > 0) blob.__lumeoAudioMs = soundMs;
    // The gateway was asked to cut the text at the boundary, so the text it
    // handed back is already the part of the chunk that belongs here, and
    // it is joined the way the words are joined in the recording.
    //
    // The words are not joined again here: a mark of punctuation belongs to
    // the word before it, and a word that is written without spaces must
    // not grow one between its characters. The gateway knows that, because
    // it has the whole of the recording to look at.
    if (overlapMs > 0 && words?.length && !transcription.text) {
      const mine = words.filter((w) => Number(w?.end) > overlapMs);
      const text = mine.map((w) => String(w?.word ?? "")).join(" ").replace(/\s+/g, " ").trim();
      if (text) transcription.text = text;
    }
    // The boundary for the next chunk is worked out here, while the words
    // of this chunk are in hand.
    //
    // The next chunk begins with the tail of this one, and the tail
    // begins wherever this chunk was cut. The cut falls in the middle of
    // a word now and then, and the part of the word that is left over is
    // read as a word of its own at the front of the next chunk. So the
    // boundary is put where the last word of this chunk ended, which is
    // a place between two words.
    //
    // The boundary is measured in the sound of the next chunk: the tail
    // is that long, and the last word ended that much before the end of
    // this chunk.
    if (words?.length) {
      const last = words[words.length - 1];
      const audioMs = Number(blob?.__lumeoAudioMs) || 0;
      const tailMs = Number(blob?.__lumeoTailMs) || 0;
      const lastEnd = Number(last?.end) || 0;
      const lastStart = Number(last?.start) || 0;
      // The last word of this chunk is where the next chunk begins: it is
      // the word the cut fell in, so the part of it that is left over is
      // read as a word of its own at the front of the next chunk.
      //
      // The next chunk begins with the tail of this one, so the word is at
      // the front of it, and the place it ends there is the place the cut
      // belongs.
      // The last word of this chunk is the one the cut fell in: it reaches
      // past the end of the recording, so the part of it that is left
      // over is read as a word of its own at the front of the next chunk.
      //
      // The word before it is whole, and it is the last word that was
      // said in this chunk. The next chunk begins with the tail of this
      // one, so that word is at the front of the next chunk too, and the
      // boundary is put where it ended.
      //
      // Everything after it is thrown away: the part of the cut word that
      // is left over, and the word itself, which the next chunk holds
      // whole.
      const whole = [...words].reverse().find((w) => Number(w?.end) || 0 <= audioMs);
      const wholeEnd = Number(whole?.end) || 0;
      if (wholeEnd > 0) {
        const boundary = wholeEnd - audioMs + tailMs;
        if (boundary > 0) {
          sessionRef.nextBoundaryMs = Math.round(boundary);
        }
      }
    }
    // Where the cut falls, when it is put on the clock instead of on the
    // words.
    //
    // The chunks are cut on the wall clock, so every chunk ends at the
    // same moment of the video every time. The words that were said
    // there are not known the same way: the recognition is different
    // every time the recording is made, and a difference of a few
    // hundredths of a second in where a word ends decides which word is
    // the last whole one — and that decided the place of the cut, which
    // moved the subtitles by up to forty seconds.
    //
    // So the cut is put on the clock. The words that reach past it are
    // this chunk's own, and the gateway keeps such a word whole, so
    // both chunks have whole words in them.
    const onTheClock = boundaryOnTheClock(blob);
    if (onTheClock > 0) {
      sessionRef.nextBoundaryMs = Math.round(onTheClock);
    }
    // This chunk's tail is what the next chunk repeats.
    if (blob?.__lumeoTail) sessionRef.pendingTail = blob.__lumeoTail;
    // The recogniser writes a note when it hears music in the background.
    // It is not a word, so it is not translated and it should not reach
    // the screen either.
    // The chunk begins with the last second of the one before it, so the
    // words in that part were already said. They are taken off the front
    // here: the earlier chunk said them, and saying them twice is worse
    // than a line that starts a little late.
    //
    // The overlap is found by comparing the words: the text of the chunk
    // starts with what the chunk before it ended with. A language that is
    // written without spaces is compared the same way, by the words
    // themselves rather than by the spaces between them.
    const joinedText = words?.length
      ? words.map((w) => String(w?.word ?? "")).join(" ").replace(/\s+/g, " ").trim()
      : "";
    let trimmed = String(transcription.text || joinedText || "");
    if (overlapMs > 0 && words?.length) {
      // The gateway was asked to cut the text at the boundary, so the text
      // it handed back is already the part of the chunk that belongs here.
      // The cut was made on the words, so it never falls in the middle of
      // one.
      //
      // The words are counted to see whether the cut happened: a chunk
      // whose words all end before the boundary was said already, and
      // there is nothing left to speak.
      const kept = words.filter((w) => Number(w?.end) > overlapMs);
      if (!kept.length) return;
    }
    if (overlapMs > 0 && !words?.length && sessionRef.lastChunkText) {
      // The gateway did not give the words, so the words that were said
      // twice are found by comparing the texts.
      const cut = findRepeatedHead(trimmed, sessionRef.lastChunkText);
      if (cut > 0) trimmed = trimmed.slice(cut);
      const broken = findBrokenWordHead(trimmed, sessionRef.lastChunkText);
      if (broken > 0) trimmed = trimmed.slice(broken);
      trimmed = trimmed.replace(/^[\s,.;:!?、，。；：！？]+/, "").trim();
    }
    if (!trimmed) return;
    const sourceText = trimmed
      .replace(/[\u{1F3B5}-\u{1F3BC}\u{266A}-\u{266F}\u{1F1A6}-\u{1F1A9}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!sourceText || sourceText.length < 2) return;
    // A chunk of silence comes back as a row of dots. It is not speech, so
    // it is not translated and it does not go on the screen either.
    if (!isSpeakableText(sourceText)) return;
    // The chunk before this one ended with this text, so the next chunk
    // can find the part it repeats.
    sessionRef.lastChunkText = sourceText;


    const userPrompt = [
      contextText,
      `Translate only the last line:\n${sourceText}`,
    ].filter(Boolean).join("\n");
    markStep(sessionRef, "翻译开始");
    let translationResponse;
    // The gateway hands the translation back with the words when it was
    // asked for both. Nothing more is sent over the link when it did.
    const combined = String(transcription?.translation || "").trim();
    if (combined) {
      markStep(sessionRef, "翻译返回");
      await finishChunkWithTranslation(sessionRef, context, combined, sourceText, blob, fetchWithDeadline);
      return;
    }
    try {
      translationResponse = await fetchWithDeadline(`${kymaBase}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + kymaKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: translateModel,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0.2,
        }),
        signal: sessionRef.abortController.signal,
      }, "translation");
    } catch (err) {
      if (!isCurrent()) return;
      if (err?.name === "AbortError" && sessionRef.abortController?.signal?.aborted) return;
      context.onError?.({
        user: "翻译服务多次重试都没有回应。用局域网地址代替公网地址会快很多。",
      });
      return;
    }
    if (!isCurrent()) return;
    if (!translationResponse.ok) {
      const body = await translationResponse.text().catch(() => "");
      // The original text was put on the screen when it was recognised.
      // Leaving it there with no translation beside it looks like a line
      // that was never translated, so the target line is cleared and the
      // failure is reported instead.
      context.onTargetText?.("");
      reportChunkFailure(sessionRef, context, parseKymaError(translationResponse.status, body));
      return;
    }

    const translation = await translationResponse.json().catch(() => ({}));
    markStep(sessionRef, "翻译返回");
    const targetText = String(translation?.choices?.[0]?.message?.content || "").trim();
    if (!targetText) return;

    await finishChunkWithTranslation(sessionRef, context, targetText, sourceText, blob, fetchWithDeadline);
  }

  // Turn a translated line into a voice and put it in its place.
  //
  // Both paths come through here: the one where the translation was asked
  // for on its own, and the one where the gateway handed it back with the
  // words. The rest of the chunk is the same either way.
  async function finishChunkWithTranslation(sessionRef, context, targetText, sourceText, blob, fetchWithDeadline) {
    const isCurrent = () => sessionRef === context.getActiveSession?.()
      && sessionRef.token === context.getPageToken?.();
    const kymaBase = context.kymaBase || "";
    const kymaKey = sessionRef.kymaKey || context.kymaKey || "";
    const speechModel = context.getSettings?.()?.speechModel || "zh_male_1";
    const voiceId = window.LumeoVoicePicker?.resolveStandardVoice?.(
      context.getSettings?.()?.standardVoice
    ) || context.getSettings?.()?.standardVoice || "";
    const parseKymaError = context.parseKymaError || ((status, body) => ({ status, user: body || "处理管线出错" }));
    const chunkMeta = blob?.__lumeoChunk || { index: 0, sourceStartMs: 0, sourceEndMs: DEFAULT_CHUNK_MS };

    if (!Array.isArray(sessionRef.contextLines)) sessionRef.contextLines = [];
    sessionRef.contextLines.push(sourceText);
    if (sessionRef.contextLines.length > 8) {
      sessionRef.contextLines.splice(0, sessionRef.contextLines.length - 8);
    }

    // The gateway can stream the synthesis, so the first audio arrives while
    // the rest is still being computed. The player does not need that yet --
    // it needs the whole line to know how long it is -- but asking for it
    // keeps the gateway warm and lets a future player start sooner.
    // The voice comes back as audio, and on a slow link the reply is paid
    // for twice: once going out and once coming back. Opus carries speech
    // at a quarter of the size of mp3, and the words sound the same.
    const speechBody = {
      model: speechModel,
      input: targetText,
      voice_id: voiceId,
      response_format: prefersCompressedAudio(context) ? "opus" : "mp3",
    };
    if (speechBody.response_format === "opus") {
      // Speech does not need much: the words come out the same at a
      // quarter of the usual rate.
      speechBody.bitrate = 24;
    }
    // Only a manual speed reaches the gateway. In "auto" mode the speed is
    // decided per line when it is played, and baking it into the synthesis
    // would throw the cache away for every line.
    //
    // The question of whether the speed is the user's own is asked in one
    // place, because two places used to ask it in two ways.
    const voiceSettings = context.getSettings?.() || {};
    const manualSpeed = window.LumeoAudioUtils?.manualSpeechSpeed?.(voiceSettings) || 0;
    if (manualSpeed > 0) {
      speechBody.speed = manualSpeed;
    }
    if (context.getSettings?.()?.gatewayStreaming === true) {
      speechBody.stream = true;
    }

    markStep(sessionRef, "合成开始", { 格式: speechBody.response_format, 码率: speechBody.bitrate });
    let speechResponse;
    try {
      speechResponse = await fetchWithDeadline(`${kymaBase}/audio/speech`, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + kymaKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(speechBody),
        signal: sessionRef.abortController.signal,
      }, "speech");
    } catch (err) {
      if (!isCurrent()) return;
      if (err?.name === "AbortError" && sessionRef.abortController?.signal?.aborted) return;
      context.onError?.({
        user: "配音服务多次重试都没有回应。用局域网地址代替公网地址会快很多。",
      });
      return;
    }
    if (!isCurrent()) return;
    if (!speechResponse.ok) {
      const body = await speechResponse.text().catch(() => "");
      context.onError?.(parseKymaError(speechResponse.status, body));
      return;
    }

    // Read the body chunk by chunk when the gateway streams. The bytes are
    // collected as they arrive rather than in one lump, so the request is
    // already half-done while the gateway is still synthesising.
    let arrayBuffer;
    try {
      const reader = speechResponse.body?.getReader?.();
      if (reader) {
        const chunks = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.byteLength) {
            chunks.push(value);
            total += value.byteLength;
          }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        arrayBuffer = merged.buffer;
      } else {
        arrayBuffer = await speechResponse.arrayBuffer();
      }
    } catch {
      return;
    }
    if (!isCurrent()) return;

    // The size is read before the decode, because decoding takes the
    // buffer apart and the size is gone afterwards.
    const audioBytes = arrayBuffer?.byteLength || 0;
    let contentType = "";
    try {
      contentType = speechResponse?.headers?.get?.("content-type") || "";
    } catch {}
    markStep(sessionRef, "合成返回", { 字节: audioBytes, 类型: contentType });
    // The sound is kept, when it is asked for, and the decoding takes the
    // bytes apart, so a copy is made first.
    let keptBytes = null;
    try {
      if (Array.isArray(window.__lumeoKeptAudio)) {
        keptBytes = new Uint8Array(arrayBuffer.byteLength);
        keptBytes.set(new Uint8Array(arrayBuffer));
      }
    } catch {}
    let audioBuffer;
    try {
      audioBuffer = await sessionRef.audioCtx.decodeAudioData(arrayBuffer);
    } catch (err) {
      markStep(sessionRef, "解码失败", { 错误: err?.name, 字节: audioBytes });
      return;
    }
    if (!isCurrent()) return;

    // The sound of this line, kept so that it can be listened to on its
    // own. A line that was cut off or that came late is heard wrongly,
    // and the sound is the only way to hear it.
    //
    // The sound is only kept when it is asked for: a run that does not
    // ask for it keeps nothing, so a long session does not fill the
    // memory with sound nobody will listen to.
    try {
      // The sound is kept in a list of its own, so that a run that asks
      // for it can find it without knowing which session it belongs to.
      const keep = window.__lumeoKeptAudio || null;
      if (keep !== null) {
        keep.push({
          text: String(targetText || ""),
          sourceText: String(sourceText || ""),
          slotStartMs: Number(chunkMeta?.sourceStartMs) || 0,
          slotEndMs: Number(chunkMeta?.sourceEndMs) || 0,
          bytes: keptBytes,
          contentType,
        });
        if (keep.length > 60) keep.splice(0, keep.length - 60);
        sessionRef.keepAudio = keep;
      }
    } catch {}

    // The chunk came out. A failure that was a while ago is not a
    // failure that is happening now, so the count of failures is put
    // back to nothing: only failures in a row hold the picture still.
    sessionRef.failedChunks = 0;

    enqueueOrderedDub(sessionRef, { ...chunkMeta, sourceText, targetText }, audioBuffer, context);
    context.onChunkDone?.();
  }

  function clearDubTextTimers(sessionRef) {
    if (!sessionRef?.dubTextTimers) return;
    for (const timer of sessionRef.dubTextTimers) {
      try { clearTimeout(timer); } catch {}
    }
    sessionRef.dubTextTimers = null;
  }

  function stopDubPlayback(sessionRef) {
    clearDubTextTimers(sessionRef);
    if (sessionRef?.activeSources) {
      for (const source of sessionRef.activeSources) {
        try { source.stop(); } catch {}
      }
      sessionRef.activeSources.clear();
    }
    if (sessionRef) {
      sessionRef.lastScheduledDubItem = null;
      sessionRef.nextPlayAt = 0;
      sessionRef.duckUntil = 0;
    }
  }

  // Translate a chunk's source slot into AudioContext time. `startAt` is when
  // playback should begin, `rate` is the speed needed to fit the slot, and
  // `expired` means the video already moved past this chunk entirely.
  function computeDubTiming(meta = {}, audioDuration = 0, context = {}, audioNow = 0) {
    const slotStart = Math.max(0, (Number(meta.sourceStartMs) || 0) / 1000);
    const slotEnd = Math.max(slotStart + 0.25, (Number(meta.sourceEndMs) || 0) / 1000);
    const duration = Math.max(0, Number(audioDuration) || 0);
    const video = typeof context.getVideo === "function" ? context.getVideo() : null;
    const rawTime = Number(video?.currentTime);
    if (!Number.isFinite(rawTime)) {
      return { anchored: false, slotStart, slotEnd, duration };
    }
    const videoRate = Math.max(0.25, Number(video?.playbackRate) || 1);
    const lateness = Math.max(0, rawTime - slotStart);
    const expired = rawTime > slotEnd + LATE_GRACE_SECONDS;
    const slotSeconds = Math.max(0.25, (slotEnd - slotStart) / videoRate);
    const remaining = Math.max(0, (slotEnd - rawTime) / videoRate);
    const wait = Math.max(0, (slotStart - rawTime) / videoRate);
    const startAt = audioNow + 0.05 + (expired ? 0 : wait);
    let rate = 1;
    if (duration > slotSeconds) {
      rate = Math.min(MAX_FIT_RATE, duration / slotSeconds);
    }
    if (!expired && lateness > 0 && remaining > 0.15 && duration > remaining) {
      rate = Math.max(rate, Math.min(MAX_CATCHUP_RATE, duration / remaining));
    }
    return {
      anchored: true,
      slotStart,
      slotEnd,
      duration,
      lateness,
      expired,
      startAt,
      rate,
      endAt: startAt + duration / Math.max(0.5, rate),
    };
  }

  // Play one chunk in buffered mode.
  //
  // The chunk speaks as soon as it is ready, back to back with the previous
  // one, and its slot length tells the controller how far the dub has moved
  // along the video timeline. The picture is then released to follow.
  /**
   * Write down what was said, when it was meant to be said, and how long
   * it took.
   *
   * A line that overruns its slot is faded out when the next one comes,
   * and a line that starts late is not heard until it is. Neither shows
   * in the subtitles, so this is the only place they can be seen.
   */
  /**
   * Whether one line follows another in the recording.
   *
   * The video may have a silence between two lines, and the dubbing
   * goes over that silence without a pause. Comparing how far apart the
   * two lines were said on the sound against how far apart they were on
   * the video then says the second line was late when nothing was wrong.
   *
   * So the two are only compared when they are next to each other in the
   * recording, with no silence between them.
   */
  function isNextAfter(previous, line) {
    const previousEnd = Number(previous?.slotEndMs) || 0;
    const thisStart = Number(line?.slotStartMs) || 0;
    return previousEnd > 0 && thisStart > 0 && thisStart - previousEnd <= 1500;
  }

  function noteDubLine(sessionRef, item, line) {
    try {
      const previous = sessionRef.lastDubItem;
      const overran = previous && item.startAt < previous.endAt;
      sessionRef.lastDubItem = item;
      sessionRef.dubTimeline = sessionRef.dubTimeline || [];
      sessionRef.dubTimeline.push({
        text: String(line.text || ""),
        slotStartMs: Number(line.slotStartMs) || 0,
        slotEndMs: Number(line.slotEndMs) || 0,
        spokenSeconds: Math.round((Number(line.spokenSeconds) || 0) * 100) / 100,
        slotSeconds: Math.round((Number(line.slotSeconds) || 0) * 100) / 100,
        speed: Math.round((Number(line.speed) || 1) * 100) / 100,
        // How far behind the video this line began.
        //
        // The two clocks are not the same — the audio runs on its own — so
        // what is compared is the gap between one line and the next on
        // the audio, against the same gap on the video. The line before
        // this one is the one to compare with, because the first line has
        // nothing before it.
        startedLateBy: previous && isNextAfter(previous, line)
          ? Math.round(((
              (item.startAt - previous.startAt)
              - ((Number(line.slotStartMs) || 0) - (Number(previous.slotStartMs) || 0)) / 1000
            ) || 0) * 100) / 100
          : 0,
        audioGapSeconds: previous
          ? Math.round((item.startAt - previous.startAt) * 100) / 100
          : 0,
        overranPrevious: !!overran,
        fadedOut: !!overran,
        at: Math.round(item.startAt * 1000) / 1000,
      });
      if (sessionRef.dubTimeline.length > 200) {
        sessionRef.dubTimeline.splice(0, sessionRef.dubTimeline.length - 200);
      }
    } catch {}
  }

  /**
   * Whether a status says the answer will come later.
   *
   * The provider's cluster being full is one of these. An answer that
   * says the allowance is used up is not, because waiting does not put
   * the allowance back.
   */
  /**
   * Say that a chunk could not be made.
   *
   * When the answers keep failing, the picture is held still. A picture
   * that keeps moving while there is no voice to it runs away from the
   * dubbing, and the dubbing can never catch up again. A picture that
   * stops, with a message saying why, is a picture the viewer can see
   * is not working yet.
   */
  function reportChunkFailure(sessionRef, context, error) {
    sessionRef.failedChunks = (Number(sessionRef.failedChunks) || 0) + 1;
    const failed = sessionRef.failedChunks;
    if (failed >= FAILED_CHUNKS_BEFORE_HOLDING) {
      // Hold the picture still. The slowest rate a browser accepts is
      // used, and the rate that was asked for is written down so that it
      // is known the picture was held on purpose.
      try {
        sessionRef.pictureHeldForFailure = true;
        setRate(context.getVideo?.(), PICTURE_HOLD_RATE);
      } catch {}
    }
    context.onError?.({
      ...error,
      user: failed >= FAILED_CHUNKS_BEFORE_HOLDING
        ? `${error?.user || "服务暂时没有回应。"} 画面已停住，等服务恢复。`
        : error?.user,
    });
  }

  function isBusyStatus(status) {
    const code = Number(status);
    // 429: the rate is spent. 503: the service is not taking requests
    // now. 529: the provider's cluster is full. 502: the link in front
    // of the gateway gave up, which it does now and then and which is
    // worth waiting for because it comes back on its own.
    //
    // None of these say the request was wrong, so none of them use up
    // the attempts that a wrong request gets.
    return code === 429 || code === 502 || code === 503 || code === 529;
  }

  function playBufferedDubItem(sessionRef, audioBuffer, context = {}, meta = {}) {
    const audioCtx = sessionRef.audioCtx;
    const now = audioCtx.currentTime;
    const duration = Math.max(0, Number(audioBuffer.duration) || 0);

    // Speak right after the previous line instead of stacking on top of it.
    const previous = sessionRef.lastScheduledDubItem;
    let startAt = Math.max(now + 0.05, Number(sessionRef.nextPlayAt) || 0);
    if (previous?.source && Number.isFinite(previous.endAt) && previous.endAt > startAt) {
      startAt = previous.endAt;
    }

    // Fit the line into its slot when it is too long, but never speed it up
    // beyond legibility: the picture stretches to fit the dub, not the other
    // way round.
    const slotSeconds = Math.max(
      0.25,
      ((Number(meta.sourceEndMs) || 0) - (Number(meta.sourceStartMs) || 0)) / 1000,
    );
    let rate = 1;
    if (duration > slotSeconds) {
      rate = Math.min(MAX_FIT_RATE, duration / slotSeconds);
    }

    const source = audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    if (source.playbackRate) source.playbackRate.value = rate;
    const playedDuration = duration / Math.max(0.5, rate);

    let gain = null;
    if (typeof audioCtx.createGain === "function") {
      gain = audioCtx.createGain();
      gain.gain.value = 1;
      source.connect(gain);
      gain.connect(sessionRef.outputGain);
    } else {
      source.connect(sessionRef.outputGain);
    }

    // A line that overran its slot may still be speaking when the next cue
    // comes due; fade it out so the fresh chunk starts cleanly.
    if (previous?.source && previous.source !== source && startAt < previous.endAt) {
      const fadeAt = Math.max(now, startAt - 0.12);
      try {
        previous.gain?.gain?.cancelScheduledValues?.(now);
        previous.gain?.gain?.setValueAtTime?.(1, fadeAt);
        previous.gain?.gain?.linearRampToValueAtTime?.(0, Math.max(fadeAt + 0.02, startAt));
      } catch {}
      try { previous.source.stop(Math.max(now + 0.02, startAt)); } catch {}
    }

    const item = { source, gain, meta, startAt, endAt: startAt + playedDuration };
    sessionRef.activeSources = sessionRef.activeSources || new Set();
    sessionRef.activeSources.add(source);
    sessionRef.lastScheduledDubItem = item;

    noteDubLine(sessionRef, item, {
      text: String(meta.targetText || meta.sourceText || ""),
      slotStartMs: Number(meta.sourceStartMs) || 0,
      slotEndMs: Number(meta.sourceEndMs) || 0,
      spokenSeconds: playedDuration,
      slotSeconds,
      speed: rate,
    });
    const onEnded = () => {
      sessionRef.activeSources?.delete(source);
      if (sessionRef.lastScheduledDubItem === item) sessionRef.lastScheduledDubItem = null;
    };
    if (typeof source.addEventListener === "function") {
      source.addEventListener("ended", onEnded);
    } else {
      source.onended = onEnded;
    }

    try {
      source.start(startAt);
    } catch {
      sessionRef.activeSources.delete(source);
      if (sessionRef.lastScheduledDubItem === item) sessionRef.lastScheduledDubItem = null;
      return false;
    }
    sessionRef.nextPlayAt = item.endAt;

    // The picture may only be released once the dub is far enough ahead of it.
    // Until then the picture stays frozen: a picture that runs before the dub
    // is ready is exactly the desync this mode exists to remove.
    const bufferState = getBufferState(sessionRef);
    if (!bufferState.released) {
      updateBufferLead(sessionRef, context);
      // The picture needs enough material *ahead* of it: the chunks already
      // spoken plus the ones still queued.
      const ahead = bufferState.dubClock + bufferState.buffered * 5;
      const deepEnough = ahead >= bufferState.targetChunks * 5;
      // A silent source never fills the buffer, so release as soon as the
      // dub has spoken once and the picture has something to stay behind.
      const spokenOnce = bufferState.dubClock > 0 && bufferState.leadReady;
      if (deepEnough || spokenOnce) bufferState.released = true;
    }
    applyBufferDecision(sessionRef, context);

    showBufferedSubtitle(sessionRef, context, meta, startAt);
    markStep(sessionRef, "上屏");
    duckOriginalAudio(sessionRef, context, item, startAt, playedDuration);
    return true;
  }

  // Show the translated line when its voice actually starts, exactly like the
  // picture-anchored path does.
  function showBufferedSubtitle(sessionRef, context, meta, startAt) {
    if (!meta?.sourceText && !meta?.targetText) return;
    const audioCtx = sessionRef.audioCtx;
    const generation = Number(sessionRef.dubGeneration) || 0;
    const delay = Math.max(0, (startAt - audioCtx.currentTime) * 1000);
    let timer = null;
    const showText = () => {
      sessionRef.dubTextTimers?.delete(timer);
      if (sessionRef !== context.getActiveSession?.()) return;
      if (context.getPageToken && sessionRef.token !== context.getPageToken()) return;
      if ((Number(sessionRef.dubGeneration) || 0) !== generation) return;
      try { context.onSourceText?.(meta.sourceText || ""); } catch {}
      try { context.onTargetText?.(meta.targetText || ""); } catch {}
    };
    const scheduleTextCheck = (ms) => {
      timer = setTimeout(showText, ms);
      sessionRef.dubTextTimers = sessionRef.dubTextTimers || new Set();
      sessionRef.dubTextTimers.add(timer);
    };
    scheduleTextCheck(delay);
  }

  // Duck the original track while the dub speaks, then bring it back.
  function duckOriginalAudio(sessionRef, context, item, startAt, duration) {
    const video = typeof context.getVideo === "function" ? context.getVideo() : null;
    if (!video) return;
    const settings = context.getSettings?.() || {};
    if (settings.muteOriginal) {
      video.muted = true;
      video.volume = 0;
      return;
    }
    const audioCtx = sessionRef.audioCtx;
    const originalVolume = settings.originalVolume ?? 18;
    const endAt = startAt + duration;
    sessionRef.duckUntil = endAt;

    const delayToStart = Math.max(0, (startAt - audioCtx.currentTime) * 1000);
    const delayToEnd = Math.max(0, (endAt - audioCtx.currentTime) * 1000);

    setTimeout(() => {
      if (sessionRef === context.getActiveSession?.() && sessionRef.token === context.getPageToken?.()) {
        const liveSettings = context.getSettings?.() || settings;
        if (!liveSettings.muteOriginal) {
          const liveVol = liveSettings.originalVolume ?? originalVolume;
          video.volume = Math.max(0, Math.min(1, (liveVol * 0.15) / 100));
        }
      }
    }, delayToStart);

    setTimeout(() => {
      if (sessionRef === context.getActiveSession?.() && sessionRef.token === context.getPageToken?.()) {
        const liveSettings = context.getSettings?.() || settings;
        if (!liveSettings.muteOriginal) {
          if (audioCtx.currentTime >= (sessionRef.duckUntil || 0) - 0.05) {
            const liveVol = liveSettings.originalVolume ?? originalVolume;
            video.volume = Math.max(0, Math.min(1, liveVol / 100));
          }
        }
      }
    }, delayToEnd);
  }

  function playDubItem(sessionRef, audioBuffer, context = {}, meta = {}) {
    if (!sessionRef || !audioBuffer || !sessionRef.audioCtx) return false;
    const audioCtx = sessionRef.audioCtx;
    const now = audioCtx.currentTime;
    const bufferedMode = isBufferedMode(sessionRef, context);
    if (bufferedMode) {
      // The dub is the master clock: it speaks the moment the chunk is ready,
      // and the picture is held back to match it.
      noteDubSpoken(sessionRef, meta);
      const played = playBufferedDubItem(sessionRef, audioBuffer, context, meta);
      if (played) scheduleBufferTick(sessionRef, context);
      return played;
    }

    const timing = computeDubTiming(meta, audioBuffer.duration, context, now);

    if (timing.expired) {
      sessionRef.dubSkippedLate = (Number(sessionRef.dubSkippedLate) || 0) + 1;
      try { context.onChunkSkipped?.({ ...meta, reason: "late" }); } catch {}
      return false;
    }

    const previous = sessionRef.lastScheduledDubItem;
    let startAt;
    let rate;
    if (timing.anchored) {
      startAt = timing.startAt;
      rate = timing.rate;
      // Late chunks start as soon as they are ready. If the previous chunk is
      // still speaking, run this one right after it instead of stacking both
      // at the same instant and cutting the older line off.
      if (timing.lateness > 0
        && previous?.source
        && Number.isFinite(previous.endAt)
        && previous.endAt > startAt) {
        startAt = previous.endAt;
      }
    } else {
      // Legacy fallback when no video clock is available (tests, detached
      // players): keep the old bounded queue behavior.
      if (sessionRef.nextPlayAt < now) sessionRef.nextPlayAt = 0;
      if (sessionRef.nextPlayAt - now > 2.0) sessionRef.nextPlayAt = now + 0.05;
      startAt = Math.max(now + 0.05, sessionRef.nextPlayAt);
      const chunkSeconds = (Number(meta.sourceEndMs) - Number(meta.sourceStartMs)) / 1000;
      const targetDuration = (chunkSeconds > 0 ? chunkSeconds : 5.0) / (Number(context.getVideo?.()?.playbackRate) || 1);
      const speedRatio = (Number(audioBuffer.duration) || 0) / targetDuration;
      rate = speedRatio > 1.05 ? Math.min(speedRatio, MAX_FIT_RATE) : 1.0;
    }

    const source = audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    if (source.playbackRate) source.playbackRate.value = rate;
    const duration = (Number(audioBuffer.duration) || 0) / Math.max(0.5, rate);

    let gain = null;
    if (typeof audioCtx.createGain === "function") {
      gain = audioCtx.createGain();
      gain.gain.value = 1;
      source.connect(gain);
      gain.connect(sessionRef.outputGain);
    } else {
      source.connect(sessionRef.outputGain);
    }

    // A line that overran its slot may still be playing when the next cue is
    // due. Fade it out at the boundary so the fresh chunk starts on time
    // instead of stacking behind it.
    if (previous?.source && previous.source !== source && startAt < previous.endAt) {
      const fadeAt = Math.max(now, startAt - 0.12);
      try {
        previous.gain?.gain?.cancelScheduledValues?.(now);
        previous.gain?.gain?.setValueAtTime?.(1, fadeAt);
        previous.gain?.gain?.linearRampToValueAtTime?.(0, Math.max(fadeAt + 0.02, startAt));
      } catch {}
      try { previous.source.stop(Math.max(now + 0.02, startAt)); } catch {}
    }

    const item = {
      source,
      gain,
      meta,
      startAt,
      endAt: startAt + duration,
    };
    sessionRef.activeSources = sessionRef.activeSources || new Set();
    sessionRef.activeSources.add(source);
    sessionRef.lastScheduledDubItem = item;
    noteDubLine(sessionRef, item, {
      text: String(meta.targetText || meta.sourceText || ""),
      slotStartMs: Math.round((Number(timing.slotStart) || 0) * 1000),
      slotEndMs: Math.round((Number(timing.slotEnd) || 0) * 1000),
      spokenSeconds: duration,
      slotSeconds: Math.max(0, (Number(timing.slotEnd) || 0) - (Number(timing.slotStart) || 0)),
      speed: Number(timing.rate) || 1,
    });
    const onEnded = () => {
      sessionRef.activeSources?.delete(source);
      if (sessionRef.lastScheduledDubItem === item) sessionRef.lastScheduledDubItem = null;
    };
    if (typeof source.addEventListener === "function") {
      source.addEventListener("ended", onEnded);
    } else {
      source.onended = onEnded;
    }

    try {
      source.start(startAt);
    } catch {
      sessionRef.activeSources.delete(source);
      if (sessionRef.lastScheduledDubItem === item) sessionRef.lastScheduledDubItem = null;
      return false;
    }
    sessionRef.nextPlayAt = item.endAt;
    // Show the translated line when its voice actually starts. Showing it at
    // translation time made the subtitle run ahead of the dub by the whole
    // TTS latency.
    if (meta.sourceText || meta.targetText) {
      if (!timing.anchored) {
        try { context.onSourceText?.(meta.sourceText || ""); } catch {}
        try { context.onTargetText?.(meta.targetText || ""); } catch {}
      } else {
        const generation = Number(sessionRef.dubGeneration) || 0;
        const delay = Math.max(0, (startAt - audioCtx.currentTime) * 1000);
        let timer = null;
        const scheduleTextCheck = (ms) => {
          timer = setTimeout(showText, ms);
          sessionRef.dubTextTimers = sessionRef.dubTextTimers || new Set();
          sessionRef.dubTextTimers.add(timer);
        };
        const showText = () => {
          sessionRef.dubTextTimers?.delete(timer);
          if (sessionRef !== context.getActiveSession?.()) return;
          if (context.getPageToken && sessionRef.token !== context.getPageToken()) return;
          if ((Number(sessionRef.dubGeneration) || 0) !== generation) return;
          const remainingMs = (startAt - audioCtx.currentTime) * 1000;
          if (remainingMs > 25) {
            scheduleTextCheck(remainingMs);
            return;
          }
          try { context.onSourceText?.(meta.sourceText || ""); } catch {}
          try { context.onTargetText?.(meta.targetText || ""); } catch {}
        };
        scheduleTextCheck(delay);
      }
    }

    const video = typeof context.getVideo === "function" ? context.getVideo() : null;
    if (video) {
      const settings = context.getSettings?.() || {};
      if (settings.muteOriginal) {
        video.muted = true;
        video.volume = 0;
      } else {
        const originalVolume = settings.originalVolume ?? 18;
        const endAt = startAt + duration;
        sessionRef.duckUntil = endAt;

        const delayToStart = Math.max(0, (startAt - audioCtx.currentTime) * 1000);
        const delayToEnd = Math.max(0, (endAt - audioCtx.currentTime) * 1000);

        setTimeout(() => {
          if (sessionRef === context.getActiveSession?.() && sessionRef.token === context.getPageToken?.()) {
            const liveSettings = context.getSettings?.() || settings;
            if (!liveSettings.muteOriginal) {
              const liveVol = liveSettings.originalVolume ?? originalVolume;
              video.volume = Math.max(0, Math.min(1, (liveVol * 0.15) / 100));
            }
          }
        }, delayToStart);

        setTimeout(() => {
          if (sessionRef === context.getActiveSession?.() && sessionRef.token === context.getPageToken?.()) {
            const liveSettings = context.getSettings?.() || settings;
            if (!liveSettings.muteOriginal) {
              if (audioCtx.currentTime >= (sessionRef.duckUntil || 0) - 0.05) {
                const liveVol = liveSettings.originalVolume ?? originalVolume;
                video.volume = Math.max(0, Math.min(1, liveVol / 100));
              }
            }
          }
        }, delayToEnd);
      }
    }
    return true;
  }

  window.LumeoStandardPipeline = {
    __loaded: true,
    boundaryOnTheClock,
    DEFAULT_CHUNK_MS,
    FIRST_CHUNK_MS,
    MIN_CHUNK_BYTES,
    RECORDER_MIMES,
    pickRecorderMime,
    shouldProcessChunk,
    isSpeakableText,
    findRepeatedHead,
    markStep,
    MAX_READY_CHUNKS,
    MAX_WAIT_MS,
    DRAIN_TICK_MS,
    MAX_FIT_RATE,
    MAX_CATCHUP_RATE,
    LATE_GRACE_SECONDS,
    BUFFER_TARGET_CHUNKS,
    BUFFER_LEAD_SECONDS,
    MAX_VIDEO_CATCHUP_RATE,
    MIN_BUFFER_CHUNKS,
    isBufferedMode,
    getBufferState,
    resetBufferState,
    computeBufferDecision,
    applyBufferDecision,
    scheduleBufferTick,
    noteDubBuffered,
    noteDubSpoken,
    computeDubTiming,
    clearDubTextTimers,
    stopDubPlayback,
    runChunkLoop,
    processChunk,
    enqueueOrderedDub,
    drainOrderedDub,
    resetDubState,
    playDubItem,
    playBufferedDubItem,
  };
})();
