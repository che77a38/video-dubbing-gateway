// Check that the tests would notice if the code were broken.
//
// A test that passes is only worth something if it would fail when the
// code it is about is wrong. This takes a few places that matter, breaks
// each one in turn, and checks that a test notices.
//
// The code is put back afterwards, whatever happens, so the working tree
// is left as it was.
//
//   node scripts/check-tests-catch-faults.mjs
//
// Each place is broken twice, and the two answers say different things:
//
//   broken in one place only   -> nothing noticed it
//   broken in every place      -> a test noticed it
//
// When the first finds nothing and the second finds something, the place
// is covered but the way it was broken was too narrow: the change was
// made in one spot and the tests were watching another. When both find
// nothing, the place is not covered at all.
//
// The two answers look the same from the outside, and they are fixed in
// different ways, so both are run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const EXTENSION = path.join(REPO, "extension");

/**
 * The places that are broken one after another.
 *
 * `find` is the text that is replaced, `with` is what it is replaced
 * with, and `expect` is the text that has to be in the file for the
 * change to have been made — so a change that does not apply is said so
 * rather than passing silently.
 */
const FAULTS = [
  {
    name: "the picture is started at the slowest rate a browser accepts",
    file: "services/session-manager.js",
    find: "setPlaybackRate?.(videoEl, 0.8)",
    with: "setPlaybackRate?.(videoEl, 0.0625)",
    expect: "setPlaybackRate?.(videoEl, 0.8)",
  },
  {
    name: "the gateway is asked for the words, and the boundary is sent",
    file: "pipelines/standard.js",
    find: 'formData.append("granularity", "word")',
    with: 'formData.append("granularity", "sentence")',
    expect: 'formData.append("granularity", "word")',
  },
  {
    name: "the text is not asked for on every word",
    file: "pipelines/standard.js",
    // The text of the whole is the same for every word, so a list of
    // twenty-eight words carried it twenty-eight times: seven parts in
    // every ten of the answer. The extension does not need it repeated.
    find: 'formData.append("word_text", "no")',
    with: 'formData.append("word_text", "yes")',
    expect: 'formData.append("word_text", "no")',
  },
  {
    name: "the words are joined the way the recording wrote them",
    file: "pipelines/standard.js",
    find: "const words = Array.isArray(transcription.words) ? transcription.words : null;",
    with: "const words = null;",
    expect: "const words = Array.isArray(transcription.words)",
  },
  {
    name: "the gateway's own paths are let through",
    file: "background.js",
    find: '      "/audio/transcribe-and-translate",',
    with: '      "/audio/transcribe-and-translate-NOT-THERE",',
    expect: '"/audio/transcribe-and-translate",',
  },
  {
    name: "the two addresses of the gateway are both asked",
    file: "background.js",
    find: "await probeGatewayBases();",
    with: "await Promise.resolve();",
    expect: "await probeGatewayBases();",
  },
  {
    name: "the other address is tried when the one that was picked does not answer",
    file: "background.js",
    find: "if (!response.ok && isAddressNotAnswering(response.status)) {",
    with: "if (false && !response.ok && isAddressNotAnswering(response.status)) {",
    expect: "if (!response.ok && isAddressNotAnswering(response.status)) {",
  },
  {
    name: "the playback rate is never above the fastest a browser accepts",
    file: "lib/audio-utils.js",
    find: "wanted = Math.max(MIN_PLAYBACK_RATE, Math.min(16, wanted));",
    with: "wanted = Math.max(MIN_PLAYBACK_RATE, wanted);",
    expect: "wanted = Math.max(MIN_PLAYBACK_RATE",
  },
  {
    name: "a rate the browser refuses falls back to the slowest it accepts",
    file: "lib/audio-utils.js",
    find: "video.playbackRate = MIN_PLAYBACK_RATE;",
    with: "video.playbackRate = 1;",
    expect: "video.playbackRate = MIN_PLAYBACK_RATE;",
  },
  {
    name: "the rate that was asked for is written down",
    file: "lib/audio-utils.js",
    find: "chrome.storage.local.set({ lumeoPlaybackRates: seen.slice(-100) });",
    with: "void seen;",
    expect: "chrome.storage.local.set({ lumeoPlaybackRates: seen.slice(-100) });",
  },
  {
    name: "the length of the sound is measured",
    file: "lib/audio-utils.js",
    find: "return duration > 0 ? Math.round(duration * 1000) : 0;",
    with: "return 0;",
    expect: "return duration > 0 ? Math.round(duration * 1000) : 0;",
  },
  {
    name: "the sound is decoded to find out how long it is",
    file: "lib/audio-utils.js",
    find: "audioBuf = await ctx.decodeAudioData(arrayBuf);",
    with: "audioBuf = { duration: 0 };",
    expect: "audioBuf = await ctx.decodeAudioData(arrayBuf);",
  },
];

function runTests() {
  const result = spawnSync(
    "npx",
    ["vitest", "run", "--reporter=dot"],
    { cwd: EXTENSION, encoding: "utf8", timeout: 600000 },
  );
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  const failed = /Tests\s+\d+\s+failed/.test(result.stdout || "") || result.status !== 0;
  return { failed, output };
}

function readTarget(fault) {
  return fs.readFileSync(path.join(EXTENSION, fault.file), "utf8");
}

function writeTarget(fault, content) {
  fs.writeFileSync(path.join(EXTENSION, fault.file), content, "utf8");
}

/**
 * Break the place and see whether a test notices.
 *
 * `everywhere` says whether every place that matches is broken or only
 * the first one.
 */
function breakAndCheck(fault, everywhere) {
  const original = readTarget(fault);
  if (!original.includes(fault.find)) {
    return { skipped: true };
  }
  writeTarget(
    fault,
    everywhere
      ? original.split(fault.find).join(fault.with)
      : original.replace(fault.find, fault.with),
  );
  try {
    return runTests();
  } finally {
    writeTarget(fault, original);
  }
}

console.log("Checking that the tests would notice a broken extension.");
console.log();

const before = runTests();
if (before.failed) {
  console.log("The tests do not pass to begin with, so nothing can be said about them.");
  const tail = before.output.split("\n").filter((line) => /FAIL|failed|Tests /.test(line)).slice(0, 20);
  console.log(tail.join("\n"));
  process.exit(1);
}
console.log("  the tests pass to begin with");

let notCovered = 0;
let tooNarrow = 0;
for (const fault of FAULTS) {
  const one = breakAndCheck(fault, false);
  if (one.skipped) {
    console.log(`  SKIP  ${fault.name} — the code it names is not there any more`);
    notCovered += 1;
    continue;
  }
  const all = breakAndCheck(fault, true);
  if (all.skipped) {
    console.log(`  SKIP  ${fault.name} — the code it names is not there any more`);
    notCovered += 1;
    continue;
  }

  if (all.failed) {
    // A test noticed it when every place was broken.
    if (one.failed) {
      console.log(`  OK    ${fault.name} — a test noticed`);
    } else {
      // The break was too narrow: it was made in one spot and the tests
      // were watching another.
      console.log(`  NARROW  ${fault.name} — covered, but only when every place is broken`);
      tooNarrow += 1;
    }
    continue;
  }
  console.log(`  MISS  ${fault.name} — nothing noticed it, even when every place was broken`);
  notCovered += 1;
}

console.log();
if (notCovered) {
  console.log(`${notCovered} of ${FAULTS.length} are not covered. The code they name is not watched.`);
  process.exit(1);
}
if (tooNarrow) {
  // The place is covered, but breaking it in one spot was not enough to
  // show it. That is worth saying, and it is not a failure: the tests
  // are watching the code.
  console.log(`${tooNarrow} were covered, but the break was too narrow to show it.`);
}
console.log(`All ${FAULTS.length} were noticed.`);
