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
// The places that are broken are listed in FAULTS below. Each one says
// what to change, what to look for afterwards, and how to put it back.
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
  const failed = /Tests\s+\d+\s+failed/.test(output) || (result.status !== 0);
  return { failed, output };
}

function readTarget(fault) {
  return fs.readFileSync(path.join(EXTENSION, fault.file), "utf8");
}

function writeTarget(fault, content) {
  fs.writeFileSync(path.join(EXTENSION, fault.file), content, "utf8");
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

let broken = 0;
for (const fault of FAULTS) {
  const original = readTarget(fault);
  if (!original.includes(fault.find)) {
    console.log(`  SKIP  ${fault.name} — the code it names is not there any more`);
    broken += 1;
    continue;
  }
  writeTarget(fault, original.replace(fault.find, fault.with));
  let result;
  try {
    result = runTests();
  } finally {
    writeTarget(fault, original);
  }
  if (result.failed) {
    console.log(`  OK    ${fault.name} — a test noticed`);
  } else {
    console.log(`  MISS  ${fault.name} — nothing noticed it`);
    broken += 1;
  }
}

console.log();
if (broken) {
  console.log(`${broken} of ${FAULTS.length} were not noticed. The code they name is not covered.`);
  process.exit(1);
}
console.log(`All ${FAULTS.length} were noticed.`);
