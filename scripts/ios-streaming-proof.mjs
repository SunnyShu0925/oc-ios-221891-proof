#!/usr/bin/env node
// Drives the shipped iOS app on a simulator to record the streaming list-reveal
// behaviour (issue 221891 / PR 222034), then captures stills inside the exact
// contrast window reported by the scripted provider (/proof-state).
//
// Everything runs against the real app: real onboarding, real Gateway, real
// transcript. The only scripted piece is the model provider, which serves the
// same three replies with byte-identical cadence to both build arms.
//
// UI automation uses the standalone AXe binary (no mobilebuildmcp dependency).
//
// Usage:
//   node ios-streaming-proof.mjs --phase before|after --out <dir> --app <OpenClaw.app>
//        --repo <openclaw-checkout> --mock <ios-streaming-proof-mock.mjs>
//        [--axe <path>] [--port 44180] [--gateway-port 44181] [--profile ios-sim]

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};

const phase = flag("phase");
if (phase !== "before" && phase !== "after") {
  console.error("--phase must be before or after");
  process.exit(2);
}
const appPath = path.resolve(flag("app", ""));
if (!appPath || !existsSync(appPath)) {
  console.error(`no app bundle at ${appPath || "(unset)"}`);
  process.exit(2);
}
const axe = path.resolve(flag("axe", "axe"));
const mockScript = path.resolve(flag("mock", ""));
if (!mockScript || !existsSync(mockScript)) {
  console.error(`no mock script at ${mockScript || "(unset)"}`);
  process.exit(2);
}
const repoRoot = path.resolve(flag("repo", process.cwd()));
const mockPort = Number(flag("port", "44180"));
const gatewayPort = Number(flag("gateway-port", "44181"));
const profile = flag("profile", "ios-sim");
const outDir = path.resolve(flag("out", path.join(process.cwd(), ".artifacts/ios-streaming-proof")));
const targetSha = process.env.TARGET_SHA ?? "";

mkdirSync(outDir, { recursive: true });
const logFile = path.join(outDir, "driver.log");
const note = (message) => {
  const line = `[${phase}] ${new Date().toISOString()} ${message}`;
  console.log(line);
  appendFileSync(logFile, `${line}\n`);
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    encoding: "utf8",
    cwd: options.cwd ?? repoRoot,
    env: process.env,
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 120_000,
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(
      `${command} ${commandArgs.slice(0, 4).join(" ")} failed (${result.status}):\n` +
        `${result.stderr || result.stdout}`,
    );
  }
  return result;
}

// install/launch on a slow hosted simulator can exceed the 120s default spawn
// timeout (status=null); give simctl room.
const simctl = (...simArgs) => run("xcrun", ["simctl", ...simArgs], { timeoutMs: 600_000 });
// Source-tree entry: run-node.mjs auto-builds dist on first use (the raw
// openclaw.mjs launcher requires a prebuilt dist/entry.js and fails here).
// The first call pays the one-time TypeScript build; later calls reuse it.
// The first call also pays the whole `build-all` pipeline (tsdown alone measured
// 6m18s on a hosted runner, and the remaining plugin/postbuild phases push the
// total past 10 minutes), so the spawn timeout has to cover a cold build. With
// the old 600s budget the very first CLI call died as `status=null`, i.e. it was
// killed mid-build rather than failing.
const openclaw = (...cliArgs) =>
  run("node", ["scripts/run-node.mjs", "--profile", profile, ...cliArgs], {
    timeoutMs: 1_800_000,
  }).stdout.trim();
const axeRun = (...axeArgs) => run(axe, [...axeArgs, "--udid", sim], { timeoutMs: 90_000 });

// AXe HID input can be interrupted on a slow hosted simulator ("Input stopped",
// FBSimulatorHIDSessionError.interrupted). AXe's own advice is to re-read the
// screen and retry, so wrap tap/gesture input with that retry.
const transientAxe = (result) => {
  const text = `${result.stderr || ""}${result.stdout || ""}`;
  // A non-zero exit with no output at all usually means the axe process was
  // killed by a signal (status=null) or timed out on a slow hosted simulator.
  // Treat that as transient too: re-reading the UI and retrying is the only
  // recovery, and an empty-error crash killed r14.
  const emptyOutput = !text.trim() && (result.status === null || result.status !== 0);
  return (
    emptyOutput ||
    /Input stopped|inputFailed|screen changed|screenChanged|refused|busy|timed out|Try again|inconsistent screen|Nothing accessible is at the matched element|tap point|Scroll the element into view|quarantined/i.test(
      text,
    )
  );
};

// r20: on a freshly booted hosted simulator AXe can fail before sending any
// event: "AXe could not establish simulator input. Wait for the simulator to
// finish booting... Try again...". That text matches transientAxe's /Try
// again/i, but the HID session cannot come up until the simulator settles, so
// axeInput's internal retries just burn ~50s per attempt (r19 before: three
// code-field taps ate the whole 12-min onboarding budget this way). Surface it
// immediately and let the driver cool down between attempts instead.
const hidEstablish = /could not establish simulator input/i;

// AXe v2.3 quarantines a device's HID channel after repeated interrupted input,
// and then refuses every event until the quarantine file is deleted. The error
// names the exact file, so remove that one and retry instead of dying: on a
// hosted runner the interruption that trips it is transient simulator slowness.
function unquarantine(error) {
  const message = String(error?.message ?? error);
  const match = /(\/\S*?\.sock\.quarantine\.json)/.exec(message);
  if (!match) return false;
  const removed = run("rm", ["-f", match[1]], { allowFailure: true });
  note(`cleared AXe input quarantine (${match[1]}); retrying`);
  return removed.status === 0;
}
const quarantined = (error) => /Device input is quarantined/i.test(String(error?.message ?? error));

function axeInput(...axeArgs) {
  let last = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = run(axe, [...axeArgs, "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    if (result.status === 0) return result;
    last = `${result.stderr || ""}${result.stdout || ""}`;
    // HID establishment cannot be fixed by an immediate retry; break out so the
    // caller's longer cooldown applies instead of 5x ~50s of inner retries.
    if (hidEstablish.test(last)) break;
    if (!transientAxe(result) || attempt === 4) break;
    run(axe, ["describe-ui", "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    run("sleep", ["2"], { allowFailure: true });
  }
  throw new Error(`axe ${axeArgs.slice(0, 4).join(" ")} failed:\n${last}`);
}

// Delete `count` characters from the focused field with Backspace (HID 42),
// chunked into single key-sequence calls so one process sends many keys.
function keyBackspaces(count) {
  for (let sent = 0; sent < count; sent += 40) {
    const chunk = Math.min(40, count - sent);
    run(axe, ["key-sequence", "--keycodes", Array(chunk).fill("42").join(","), "--udid", sim], {
      timeoutMs: 90_000,
      allowFailure: true,
    });
  }
}

// A setup code is several hundred characters. Sending it as individual HID key
// events took minutes on a hosted simulator and lost the field part-way through
// every time (r13: four attempts, each stopping after a few characters, then
// AXe quarantined the device). Stage the whole string in the simulator clipboard
// and paste it with one Cmd+V instead: one HID event, no per-character drift.
function pasteIntoFocusedField(text) {
  // Both clipboard helpers can time out under load (record-video + a busy
  // gateway). Retry the axe->simctl pair a few times before giving up.
  let copied;
  let lastCopy;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    copied = run(axe, ["clipboard", "copy", "--stdin", "--udid", sim], {
      timeoutMs: 90_000,
      allowFailure: true,
      input: text,
    });
    if (copied.status !== 0) {
      // r15: AXe's public clipboard helper died on the hosted simulator (exit
      // 64, output suppressed) and refused to replay. simctl pbcopy writes the
      // simulator pasteboard directly without that helper, so fall back to it.
      if (attempt === 0) note("axe clipboard copy failed; falling back to simctl pbcopy");
      copied = run("xcrun", ["simctl", "pbcopy", sim], {
        timeoutMs: 90_000,
        allowFailure: true,
        input: text,
      });
    }
    if (copied.status === 0) break;
    lastCopy = copied;
    run("sleep", ["2"], { allowFailure: true });
  }
  if (copied.status !== 0) {
    throw new Error(
      `clipboard staging failed (axe and simctl pbcopy):\n${lastCopy?.stderr || lastCopy?.stdout}`,
    );
  }
  // HID usage: 227 = Left GUI (Cmd), 25 = V. Use axeInput so a "refused" /
  // "Input stopped" result is retried with a UI re-read: the record-video child
  // shares the simulator HID channel and can refuse a one-shot key-combo.
  axeInput("key-combo", "--modifiers", "227", "--key", "25");
  run("sleep", ["1"], { allowFailure: true });
}

function deviceBooted() {
  const out = run("xcrun", ["simctl", "list", "devices"], { timeoutMs: 30_000 }).stdout;
  return out.split("\n").some((line) => line.includes(sim) && line.includes("(Booted)"));
}

// First boot on a hosted runner pays a ~2 min data migration, so the default
// 120s spawn timeout kills bootstatus mid-boot (status=null). Give it room, and
// fall back to polling device state if bootstatus hangs after printing Finished.
//
// `simctl boot` returns as soon as the boot is queued, so the slow part can
// overlap the gateway/dist build instead of running after it.
function startSimBoot() {
  run("xcrun", ["simctl", "boot", sim], { timeoutMs: 120_000, allowFailure: true });
}

function waitForSimBoot() {
  const result = run("xcrun", ["simctl", "bootstatus", sim, "-b"], {
    timeoutMs: 600_000,
    allowFailure: true,
  });
  if (result.status === 0) return;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (deviceBooted()) return;
    run("sleep", ["2"], { allowFailure: true });
  }
  throw new Error(`simulator ${sim} did not reach Booted state`);
}

function bootSim() {
  startSimBoot();
  waitForSimBoot();
}

// ---------------------------------------------------------------- app metadata

const bundleId = run("/usr/libexec/PlistBuddy", [
  "-c",
  "Print :CFBundleIdentifier",
  path.join(appPath, "Info.plist"),
]).stdout.trim();
note(`app=${appPath}`);
note(`bundle=${bundleId} target_sha=${targetSha}`);

// ------------------------------------------------------- profile configuration

function configureProfile() {
  // Same batch the repo's scripts/ios-behavior.mts --setup writes.
  const batch = [
    { path: "gateway.mode", value: "local" },
    { path: "gateway.port", value: gatewayPort },
    { path: "gateway.auth.mode", value: "token" },
    { path: "gateway.auth.token", value: randomBytes(24).toString("hex") },
    { path: "models.mode", value: "replace" },
    {
      path: "models.providers.mock-openai",
      value: {
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: "test",
        api: "openai-responses",
        request: { allowPrivateNetwork: true },
        models: [
          {
            id: "gpt-5.6-luna",
            name: "gpt-5.6-luna",
            api: "openai-responses",
            compat: { sendSessionIdHeader: true },
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 4096,
          },
        ],
      },
    },
    { path: "agents.defaults.model", value: { primary: "mock-openai/gpt-5.6-luna" } },
    {
      path: "agents.defaults.models",
      value: { "mock-openai/gpt-5.6-luna": { params: { transport: "sse", openaiWsWarmup: false } } },
    },
  ];
  const file = path.join(tmpdir(), `ios-proof-config-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(batch), { mode: 0o600 });
  openclaw("config", "set", "--batch-file", file);
  note(`profile ${profile} configured (gateway ${gatewayPort}, mock ${mockPort})`);
}

// ------------------------------------------------------------- child processes

let mock;
let gateway;

function spawnLogged(command, commandArgs, logName) {
  const child = spawn(command, commandArgs, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  const log = path.join(outDir, logName);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => appendFileSync(log, chunk));
  child.stderr.on("data", (chunk) => appendFileSync(log, chunk));
  return child;
}

async function startMock() {
  mock = spawnLogged(process.execPath, [mockScript, "--port", String(mockPort)], "mock.log");
  const deadline = Date.now() + 20_000;
  for (;;) {
    const probe = spawnSync("curl", ["-sf", `http://127.0.0.1:${mockPort}/healthz`]);
    if (probe.status === 0) return;
    if (Date.now() > deadline) throw new Error("the mock provider never became healthy");
    await delay(250);
  }
}

function listening(portToCheck) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: portToCheck }, () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

async function startGateway() {
  gateway = spawnLogged(
    process.execPath,
    ["scripts/run-node.mjs", "--profile", profile, "gateway", "--bind", "loopback"],
    "gateway.log",
  );
  const deadline = Date.now() + 240_000;
  for (;;) {
    if (await listening(gatewayPort)) {
      note("gateway listening");
      return;
    }
    if (Date.now() > deadline) throw new Error("the gateway never started listening");
    await delay(1000);
  }
}

async function proofState() {
  // The local mock server shares the runner with a busy gateway; a localhost
  // fetch can occasionally drop ("fetch failed") under load. Retry a few times
  // instead of killing an otherwise healthy scenario run.
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${mockPort}/proof-state`);
      return await response.json();
    } catch (error) {
      lastError = error;
      await delay(200);
    }
  }
  throw lastError;
}

// ------------------------------------------------------------------- simulator

let sim = process.env.IOS_SIM ?? "";
if (!sim) {
  // Do not `simctl create` here. A freshly created device is bound to whatever
  // runtime CoreSimulator picks by default, and the hosted image ships runtimes
  // (iOS 26.5) that are only partially provisioned -- booting one wedges
  // CoreSimulatorService, after which every `simctl` call returns "(null)".
  // The image's own pre-created devices are provisioned and boot far faster,
  // so reuse one and erase it for a clean slate instead.
  const listed = JSON.parse(run("xcrun", ["simctl", "list", "devices", "available", "-j"]).stdout);
  const preferredRuntimes = ["iOS-26-2"];
  const preferredDevices = ["iPhone 17", "iPhone 16e", "iPhone Air", "iPhone 17e", "iPhone 17 Pro"];
  const candidates = [];
  for (const [runtime, devices] of Object.entries(listed.devices)) {
    if (!runtime.includes("iOS")) continue;
    for (const device of devices) {
      if (device.isAvailable === false) continue;
      candidates.push({ runtime, ...device });
    }
  }
  const ranked = candidates.sort((a, b) => {
    const runtimeDelta =
      (preferredRuntimes.indexOf(a.runtime.split(".").pop()) + 1 || 99) -
      (preferredRuntimes.indexOf(b.runtime.split(".").pop()) + 1 || 99);
    if (runtimeDelta !== 0) return runtimeDelta;
    const deviceDelta =
      (preferredDevices.indexOf(a.name) + 1 || 99) - (preferredDevices.indexOf(b.name) + 1 || 99);
    return deviceDelta;
  });
  if (!ranked.length) throw new Error("no available iPhone simulator on this runner");
  sim = ranked[0].udid;
  note(`reusing ${ranked[0].runtime.split(".").pop()} ${ranked[0].name} (${sim})`);
  run("xcrun", ["simctl", "shutdown", sim], { timeoutMs: 120_000, allowFailure: true });
}
note(`sim=${sim}`);

// -------------------------------------------------------------- AXe UI helpers

function describeUi() {
  const parsed = JSON.parse(axeRun("describe-ui").stdout);
  const nodes = [];
  const walk = (node) => {
    nodes.push(node);
    node.children?.forEach(walk);
  };
  (Array.isArray(parsed) ? parsed : [parsed]).forEach(walk);
  return nodes;
}

async function waitFor(predicate, label, totalMs = 60_000) {
  const deadline = Date.now() + totalMs;
  for (;;) {
    let node;
    try {
      node = describeUi().find(predicate);
    } catch {
      node = undefined;
    }
    if (node) return node;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(700);
  }
}

const nodeIdentifier = (node) => node.AXUniqueId ?? node.AXIdentifier ?? "";
const waitForIdentifier = (identifier, totalMs = 60_000) =>
  waitFor((node) => nodeIdentifier(node) === identifier, `identifier ${identifier}`, totalMs);

const labelMatch = (label) => (node) => (node.AXLabel ?? "").trim() === label;
const idMatch = (identifier) => (node) => nodeIdentifier(node) === identifier;

// --------------------------------------------------------------------- capture

function screenshot(name) {
  const file = path.join(outDir, `${name}.png`);
  axeRun("screenshot", "--output", file);
  note(`still ${path.basename(file)}`);
  return file;
}

let recorder;
let recorderMeta;
const recordings = {};
function startRecording(name) {
  const file = path.join(outDir, `${name}.mp4`);
  recorderMeta = { name, file: path.basename(file), startedAt: Date.now() };
  recorder = spawn(axe, ["record-video", "--udid", sim, "--fps", "30", "--output", file], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  recorder.stdout.setEncoding("utf8");
  recorder.stderr.setEncoding("utf8");
  recorder.stderr.on("data", (chunk) => appendFileSync(logFile, chunk));
  note(`recording ${path.basename(file)}`);
  return file;
}

async function stopRecording() {
  if (!recorder) return;
  const child = recorder;
  recorder = undefined;
  child.kill("SIGINT");
  await new Promise((resolve) => {
    child.once("close", resolve);
    setTimeout(resolve, 15_000).unref?.();
  });
  if (recorderMeta) {
    recorderMeta.stoppedAt = Date.now();
    recordings[recorderMeta.name] = recorderMeta;
    recorderMeta = undefined;
  }
  await delay(600);
}

// ----------------------------------------------------------------------- drive

// The matched node can exist in the accessibility tree while the screen is still
// animating (right after onboarding hands off to chat), or while something else
// covers its tap point. Read the frame until it stops moving, then tap.
async function tapWhenStable(identifier, totalMs = 30_000) {
  const deadline = Date.now() + totalMs;
  let previousFrame = null;
  for (;;) {
    const node = await waitForIdentifier(identifier, Math.max(5_000, deadline - Date.now()));
    const frame = JSON.stringify(node.AXFrame ?? node.frame ?? null);
    if (frame === previousFrame && frame !== "null") {
      axeInput("tap", "--id", identifier);
      return;
    }
    previousFrame = frame;
    if (Date.now() > deadline) {
      axeInput("tap", "--id", identifier);
      return;
    }
    await delay(600);
  }
}

async function sendMessage(text) {
  // record-video shares the simulator HID channel with these input calls and can
  // refuse them ("The input was refused. No input was sent."). Retry the whole
  // sequence with a short backoff; axeInput already retries each individual
  // call, this outer loop covers a refusal that survives one full attempt.
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await tapWhenStable("chat-message-input");
      await delay(600);
      pasteIntoFocusedField(text);
      await delay(600);
      axeInput("tap", "--id", "chat-send-message");
      note(`sent "${text}" (attempt ${attempt + 1})`);
      return;
    } catch (error) {
      lastError = error;
      // r19: the composer tap also died as an axe failure with EMPTY output
      // ("axe tap --id chat-message-input failed:\n") after axeInput burned
      // its 5 internal retries, and as stale/occluded reads. All of those are
      // transient HID contention with record-video, so retry them too.
      if (!/refused|No input was sent|Input stopped|quarantined|clipboard staging failed|timed out|No accessibility element matched|Nothing accessible|tap point|failed:\s*$/i.test(String(error?.message ?? error))) {
        throw error;
      }
      if (unquarantine(error)) continue;
      note(`sendMessage input refused (attempt ${attempt + 1}); backing off`);
      run("sleep", ["5"], { allowFailure: true });
    }
  }
  throw lastError;
}

function tapNode(node, fallbackLabel) {
  const id = nodeIdentifier(node);
  if (id) {
    axeInput("tap", "--id", id);
    return id;
  }
  axeInput("tap", "--label", fallbackLabel);
  return fallbackLabel;
}

// AXe describe-ui exposes a node's frame as AXFrame (a "{{x, y}, {w, h}}"
// string); some builds also carry a decoded {x, y, width, height} object in
// `frame`. Normalise either representation to the tap-point centre so the
// stale-label coordinate fallback can be used when a label tap races a screen
// change. Returns null when no usable frame is present.
function frameCenter(node) {
  const raw = node?.AXFrame ?? node?.frame;
  let x;
  let y;
  let width;
  let height;
  if (typeof raw === "string") {
    const nums = raw.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    if (nums.length < 4) return null;
    [x, y, width, height] = nums;
  } else if (raw && typeof raw === "object") {
    ({ x, y, width, height } = raw);
  } else {
    return null;
  }
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    return null;
  }
  return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
}

// Drive the real onboarding flow by observing the screen instead of assuming a
// fixed order. Every branch is a real app control; nothing here injects pairing
// state. The loop exists because hosted-simulator HID input is flaky: a tap can
// land late or be dropped, so re-reading the screen and re-tapping is the only
// reliable way forward, and it removes the minute-long blind `--wait-timeout`
// stalls that dominated the earlier runs.
async function pairThroughOnboarding(makeSetupCode) {
  note("launching app with reset-onboarding");
  simctl(
    "launch",
    "--terminate-running-process",
    sim,
    bundleId,
    "--openclaw-reset-onboarding",
    "-AppleLanguages",
    "(en)",
    "-AppleLocale",
    "en_US",
  );
  note("app launched; driving onboarding");
  const launchAt = Date.now();

  // r16 measured 7.5 min from launch to a verified setup code on the hosted
  // simulator (paste retries included), so a 5-min cap would kill pairing
  // mid-progress. r19: eight HID-refused entry attempts can need ~12 min, so
  // the base budget is 12 min, extended once the code is verified.
  let deadline = Date.now() + 720_000;
  const lastTap = new Map();
  const staleStreaks = new Map();
  let lastScreenDump = 0;
  // typedCode means "the field verifiably holds exactly the setup code", not
  // "a type command was sent" (r14 latched it on send and never recovered from
  // a corrupted value).
  let typedCode = false;
  let applyTaps = 0;
  let codeRetypes = 0;
  // Setup codes carry a 10-minute expiry (DEVICE_BOOTSTRAP_TOKEN_TTL_MS) and
  // the iOS decoder rejects expired payloads with the generic "Setup code not
  // recognized" error. r16 issued the code before the sim boot and applied it
  // 11.5 min later: the field held the exact code yet the app rightly refused
  // it. Issue a fresh code at the start of every entry attempt instead.
  let setupCode = "";
  // r15: HID refused every tap on the (empty, enabled) code field with "The
  // input was refused. No input was sent." -- a new error class that matched
  // neither staleTree nor occludedTap and killed the run. Recover by dismissing
  // the keyboard and re-reading, but cap consecutive refusals: the code-field
  // branch `continue`s before the deadline check, so without a cap a persistent
  // refusal would loop forever.
  let refusedTaps = 0;
  // r20: consecutive "could not establish simulator input" failures. The
  // simulator needs wall-clock time to accept HID sessions, so each failure
  // gets a 10s cooldown; a long streak means the sim is wedged, so fail fast.
  let hidStreak = 0;
  const refusedInput = (error) =>
    /input was refused|No input was sent/i.test(String(error?.message ?? error));
  // r17: a tap on the (enabled) Apply button died as "Input stopped. Some input
  // may have been sent; it was not repeated." That is neither a stale read nor a
  // refusal: AXe interrupted the HID event and deliberately withheld the retry,
  // so axeInput's internal loop only burns time. Re-read the screen and let the
  // state machine decide whether the tap landed (screen advanced) or not.
  let inputStops = 0;
  const stoppedInput = (error) =>
    /Input stopped|Some input may have been sent|it was not repeated/i.test(
      String(error?.message ?? error),
    );
  const recoverFromStop = (key) => {
    inputStops += 1;
    note(`tap on ${key} interrupted by HID (Input stopped, streak ${inputStops}); re-reading`);
    lastTap.delete(key);
  };
  const recoverFromRefusal = (key) => {
    refusedTaps += 1;
    note(`tap on ${key} refused by HID (streak ${refusedTaps}); dismissing keyboard and re-reading`);
    run(axe, ["key", "40", "--udid", sim], { allowFailure: true });
    lastTap.delete(key);
  };

  const codeFieldMatch = (node) => (node.AXLabel ?? "").includes("Enter setup code");
  const readCodeValue = () => {
    try {
      const field = describeUi().find(codeFieldMatch);
      if (!field) return null;
      const value = String(field.AXValue ?? "");
      // An empty field can report its placeholder as the value.
      return value === (field.AXLabel ?? "").trim() ? "" : value;
    } catch {
      return null;
    }
  };
  const clearCodeField = () => {
    for (let round = 0; round < 4; round += 1) {
      const value = readCodeValue();
      if (value === "") return;
      keyBackspaces(Math.max((value ?? "").length, setupCode.length) + 12);
      run(axe, ["key-combo", "--modifiers", "227", "--key", "4", "--udid", sim], { allowFailure: true });
      run(axe, ["key", "42", "--udid", sim], { allowFailure: true });
      run("sleep", ["1"], { allowFailure: true });
    }
    throw new Error(`could not clear the setup code field (still reads: ${readCodeValue()})`);
  };
  // At launch the accessibility tree briefly holds only the underlying tab shell,
  // because the wizard is presented a moment later over it. Accepting that as
  // "paired" put the driver on the intro screen, where the Continue button covers
  // the composer's tap point. So completion requires (a) that a wizard control has
  // actually been seen, and (b) that the connected condition holds three
  // consecutive reads.
  let sawWizard = false;
  let connectedStreak = 0;

  // A matched element can still be covered (wizard over the tab shell, software
  // keyboard over a bottom button). AXe then refuses the tap; instead of dying,
  // dismiss the keyboard, scroll, and let the state machine re-read and retry.
  const occludedTap = (error) =>
    /Nothing accessible|tap point|Scroll the element into view/i.test(String(error?.message ?? error));
  // describe-ui and the tap are two separate commands: the screen can advance
  // between them (wizard auto-transition, a late HID event), so the matched
  // label may simply be gone. That is a stale read, not a dead end -- re-read
  // and let the state machine pick the branch for the screen that is actually up.
  const staleTree = (error) =>
    /No accessibility element matched|expected screen/i.test(String(error?.message ?? error));
  const recoverFromOcclusion = (key) => {
    note(`tap on ${key} blocked by an overlay; dismissing keyboard and scrolling`);
    run(axe, ["key", "40", "--udid", sim], { allowFailure: true });
    run(axe, ["gesture", "scroll-up", "--udid", sim], { allowFailure: true });
    lastTap.delete(key);
  };

  const tapOnce = (key, label, node) => {
    // A disabled button (Apply/Continue before their prerequisites are met)
    // cannot advance the screen, and AXe HID taps on it die as "Input stopped"
    // even after retries. Skip it; the loop services whatever enables it.
    if (node?.enabled === false) return false;
    const previous = lastTap.get(key) ?? 0;
    if (Date.now() - previous < 4_000) return false;
    lastTap.set(key, Date.now());
    try {
      const target = tapNode(node, label);
      note(`tapped ${key} (${target})`);
      refusedTaps = 0;
      inputStops = 0;
      hidStreak = 0;
      staleStreaks.delete(key);
      return true;
    } catch (error) {
      if (quarantined(error) && unquarantine(error)) {
        lastTap.delete(key);
        return false;
      }
      if (staleTree(error)) {
        const streak = (staleStreaks.get(key) ?? 0) + 1;
        staleStreaks.set(key, streak);
        // Label-matched taps can race a screen change (r16: 251 stale reads on
        // Connect in 20 min, gateway.log saw no connection attempt). After a
        // couple of stale reads, tap the node frame's centre by coordinates so
        // no AXe label re-match can swallow it. The frame arrives as AXFrame
        // "{{x, y}, {w, h}}" (or a decoded object) -- use frameCenter for both.
        const center = frameCenter(node);
        if (streak >= 2 && center) {
          note(`tap on ${key} stale ${streak}x; coordinate tap at (${center.x}, ${center.y})`);
          try {
            axeInput("tap", "-x", String(center.x), "-y", String(center.y));
            note(`coordinate tap on ${key} landed`);
            staleStreaks.delete(key);
            refusedTaps = 0;
            inputStops = 0;
            hidStreak = 0;
            return true;
          } catch (coordError) {
            note(`coordinate tap on ${key} failed; re-reading: ${String(coordError?.message ?? coordError).slice(0, 120)}`);
            lastTap.delete(key);
            return false;
          }
        }
        // If neither label nor coordinate taps can land after many tries, fail
        // fast with the on-screen labels instead of burning the whole CI step.
        if (streak >= 12) {
          throw new Error(
            `tap on ${key} stayed stale ${streak}x (frame=${JSON.stringify(node?.AXFrame ?? node?.frame ?? null)}); on screen: ${describeUi().map((n) => (n.AXLabel ?? "").trim()).filter(Boolean).slice(0, 40).join(" | ")}`,
          );
        }
        note(`tap on ${key} raced a screen change; re-reading`);
        lastTap.delete(key);
        return false;
      }
      if (refusedInput(error)) {
        if (refusedTaps >= 12) throw error;
        recoverFromRefusal(key);
        return false;
      }
      if (stoppedInput(error)) {
        if (inputStops >= 12) throw error;
        recoverFromStop(key);
        return false;
      }
      if (hidEstablish.test(String(error?.message ?? error))) {
        if (hidStreak >= 8) throw error;
        hidStreak += 1;
        note(`tap on ${key} could not establish HID input (streak ${hidStreak}); waiting for simulator input to settle`);
        run("sleep", ["10"], { allowFailure: true });
        lastTap.delete(key);
        return false;
      }
      if (!occludedTap(error)) {
        // r14: axe tap returned non-zero with empty output (likely a killed
        // process or a silent timeout). Neither staleTree nor occludedTap
        // matched, so the old code threw and killed the run. Re-read and let
        // the state machine retry instead.
        note(`tap on ${key} failed with unrecognised error; re-reading: ${String(error?.message ?? error).slice(0, 120)}`);
        lastTap.delete(key);
        return false;
      }
      recoverFromOcclusion(key);
      return false;
    }
  };

  for (;;) {
    let nodes = [];
    try {
      nodes = describeUi();
    } catch {
      nodes = [];
    }

    // r16: every wizard branch below `continue`s before the bottom deadline
    // check, so a persistently racing tap looped 20 minutes past the deadline
    // until the CI step timeout killed it. Enforce the deadline at the top of
    // the loop and record what is actually on screen when it fires.
    if (Date.now() > deadline) {
      const labels = [
        ...new Set(nodes.map((node) => (node.AXLabel ?? "").trim()).filter(Boolean)),
      ];
      throw new Error(
        `onboarding never reached chat (loop deadline); on screen: ${labels.slice(0, 40).join(" | ") || "(no labels)"}`,
      );
    }
    if (Date.now() - lastScreenDump > 30_000) {
      lastScreenDump = Date.now();
      const labels = [
        ...new Set(nodes.map((node) => (node.AXLabel ?? "").trim()).filter(Boolean)),
      ];
      note(`onboarding screen: ${labels.slice(0, 25).join(" | ") || "(no labels)"}`);
    }

    const hasLabel = (label) => nodes.some(labelMatch(label));
    const codeField = nodes.find((node) => (node.AXLabel ?? "").includes("Enter setup code"));

    // The wizard is presented OVER the tab shell, so the chat composer exists in
    // the accessibility tree from the very first frame. Completion therefore has
    // to be proven by the absence of every onboarding control plus a live gateway
    // connection -- not by the presence of the composer.
    const onboardingVisible =
      Boolean(codeField) ||
      hasLabel("Continue") ||
      hasLabel("Connect Manually") ||
      hasLabel("Scan QR") ||
      hasLabel("Connect Gateway") ||
      hasLabel("Go to Chat") ||
      hasLabel("Apply") ||
      // The staged-setup connect step has no distinctive button of its own
      // ("Connect" also exists on the disconnected chat screen), so key off its
      // section header and its escape hatch instead.
      hasLabel("Setup Link") ||
      hasLabel("Use Manual Setup");

    if (!onboardingVisible) {
      if (!sawWizard && Date.now() - launchAt < 45_000) {
        // Neither the wizard nor anything else recognisable yet; keep watching.
        await delay(700);
        continue;
      }
      if (hasLabel("Not connected yet")) {
        connectedStreak = 0;
        if (Date.now() > deadline) {
          throw new Error("chat is open but the gateway never connected");
        }
        await delay(1_000);
        continue;
      }
      if (nodes.some(idMatch("chat-message-input"))) {
        connectedStreak += 1;
        if (connectedStreak >= 3) {
          note(`paired through real onboarding (wizard seen: ${sawWizard})`);
          return;
        }
        await delay(900);
        continue;
      }
      connectedStreak = 0;
      await delay(700);
      continue;
    }
    sawWizard = true;
    connectedStreak = 0;

    // The app rejects a malformed code with an inline error and stays on the
    // manual-setup step. r14 kept typedCode latched through that rejection and
    // then hammered a no-op Apply. Treat the error as "code not entered".
    const codeRejected = nodes.some((node) =>
      `${node.AXLabel ?? ""} ${node.AXValue ?? ""}`.includes("Setup code not recognized"),
    );
    if (codeRejected && typedCode) {
      note("app rejected the setup code; clearing and re-entering");
      typedCode = false;
      applyTaps = 0;
    }

    // A local-network / trust alert can sit above the wizard on a fresh install.
    const allow = nodes.find(labelMatch("Allow"));
    if (allow) {
      tapOnce("Allow", "Allow", allow);
      await delay(1_200);
      continue;
    }

    const goToChat = nodes.find(labelMatch("Go to Chat"));
    if (goToChat) {
      tapOnce("Go to Chat", "Go to Chat", goToChat);
      await delay(1_200);
      continue;
    }

    // After Apply the wizard pushes the connect step with the setup link staged;
    // its primary action is a plain "Connect". But the disconnected chat shell
    // UNDER the wizard also carries a "Connect" button: on earlier wizard steps
    // that covered element matches first and AXe refuses the tap ("Nothing
    // accessible is at the matched element's tap point" -- killed r11). Only
    // target Connect on the connect step itself, recognised by its section
    // header / escape hatch, or by Connect being the sole wizard control left.
    const otherWizardControl =
      Boolean(codeField) ||
      hasLabel("Continue") ||
      hasLabel("Apply") ||
      hasLabel("Go to Chat") ||
      hasLabel("Connect Manually") ||
      hasLabel("Scan QR") ||
      hasLabel("Connect Gateway");
    const onConnectStep =
      hasLabel("Setup Link") || hasLabel("Use Manual Setup") || !otherWizardControl;
    if (onConnectStep) {
      // While the attempt runs the same button reads "Connecting…", so only the
      // idle label is tappable here.
      if (hasLabel("Connecting…") || hasLabel("Retry Connection")) {
        await delay(1_500);
        continue;
      }
      // The wizard is presented over the shell, so when both Connect buttons
      // are in the tree the LAST match is the topmost (wizard) one.
      const connectButton = nodes.filter(labelMatch("Connect")).pop();
      if (connectButton) {
        if (tapOnce("Connect", "Connect", connectButton)) await delay(2_000);
        else await delay(1_200);
        continue;
      }
    }

    // Apply shares the manual-setup screen with the code field and stays
    // disabled until a code is entered. Tapping it first killed r13 ("Input
    // stopped" on a disabled button, 5 retries). Enter the code first; the
    // next pass sees Apply enabled.
    const apply = nodes.find(labelMatch("Apply"));
    if (apply && !(codeField && !typedCode)) {
      // No-progress guard: three landed Apply taps that never left the
      // manual-setup screen mean the staged value is not what the app wants.
      // Re-enter the code instead of tapping a fourth time (r14: five no-op
      // taps ended in "Input stopped").
      if (codeField && applyTaps >= 3) {
        note("Apply made no progress; re-entering the setup code");
        typedCode = false;
        applyTaps = 0;
      } else {
        if (tapOnce("Apply", "Apply", apply)) applyTaps += 1;
        await delay(2_500);
        continue;
      }
    }

    if (codeField) {
      const currentValue = String(codeField.AXValue ?? "");
      if (!typedCode || currentValue !== setupCode) {
        // r19: four attempts all died on HID refusals before the paste could
        // land; eight gives the refusal-recovery cycles room to succeed.
        if (codeRetypes >= 8) {
          throw new Error(
            `setup code never stuck in the field (reads: ${currentValue.slice(0, 80)})`,
          );
        }
        codeRetypes += 1;
        setupCode = makeSetupCode();
        note(`setup code field found (entry attempt ${codeRetypes}); issued fresh code`);
        try {
          tapNode(codeField, codeField.AXLabel);
          refusedTaps = 0;
          hidStreak = 0;
        } catch (error) {
          if (quarantined(error) && unquarantine(error)) {
            await delay(2_000);
            continue;
          }
          if (staleTree(error)) {
            note("code field vanished before tap; re-reading");
            await delay(1_000);
            continue;
          }
          if (refusedInput(error)) {
            if (refusedTaps >= 12) throw error;
            recoverFromRefusal("code field");
            await delay(3_000);
            continue;
          }
          if (stoppedInput(error)) {
            if (inputStops >= 12) throw error;
            recoverFromStop("code field");
            await delay(1_000);
            continue;
          }
          if (hidEstablish.test(String(error?.message ?? error))) {
            if (hidStreak >= 8) throw error;
            hidStreak += 1;
            // No event reached the app, so this was not a real entry attempt:
            // refund it so the codeRetypes cap only counts paste-stage tries.
            codeRetypes -= 1;
            note(`code field tap could not establish HID input (streak ${hidStreak}); cooling down`);
            await delay(10_000);
            continue;
          }
          if (!occludedTap(error)) {
            note(`code field tap failed with unrecognised error; re-reading: ${String(error?.message ?? error).slice(0, 120)}`);
            await delay(1_000);
            continue;
          }
          recoverFromOcclusion("code field");
          await delay(1_000);
          continue;
        }
        await delay(800);
        try {
          clearCodeField();
          // r19: the select-all/backspace HID events in clearCodeField can
          // drop focus on a flaky hosted simulator, so the paste landed
          // nowhere and the field kept reading its placeholder. Re-tap the
          // field to restore focus before the single paste event.
          tapNode(codeField, codeField.AXLabel);
          await delay(400);
          pasteIntoFocusedField(setupCode);
        } catch (error) {
          if (quarantined(error) && unquarantine(error)) {
            await delay(2_000);
            continue;
          }
          if (refusedInput(error)) {
            // r16: after a rejection the field can lose focus, and paste cannot
            // restore it. Bounce back to the loop, which re-reads, re-taps the
            // field (restoring focus), and issues a fresh code.
            if (refusedTaps >= 12) throw error;
            recoverFromRefusal("code field");
            await delay(3_000);
            continue;
          }
          if (stoppedInput(error)) {
            if (inputStops >= 12) throw error;
            recoverFromStop("code field paste");
            await delay(1_000);
            continue;
          }
          if (hidEstablish.test(String(error?.message ?? error))) {
            if (hidStreak >= 8) throw error;
            hidStreak += 1;
            codeRetypes -= 1;
            note(`paste could not establish HID input (streak ${hidStreak}); cooling down`);
            await delay(10_000);
            continue;
          }
          // Unknown clipboard/paste failure: re-read and let the loop re-tap
          // the field and retry with a fresh code (codeRetypes caps the loop).
          note(`paste failed with unrecognised error; re-reading: ${String(error?.message ?? error).slice(0, 160)}`);
          await delay(1_000);
          continue;
        }
        await delay(800);
        // Verify what the field actually holds before letting Apply run: r14
        // died because a truncated first copy plus a full second copy sat in
        // the field and the app rejected the concatenation.
        const entered = readCodeValue();
        if (entered === setupCode) {
          typedCode = true;
          applyTaps = 0;
          // Guarantee room for Apply -> Connect -> gateway connect even when
          // code entry consumed most of the base budget.
          deadline = Math.max(deadline, Date.now() + 180_000);
          note("setup code entered and verified");
        } else {
          typedCode = false;
          note(`setup code mismatch after typing (reads: ${String(entered).slice(0, 80)}); retrying`);
        }
      }
      await delay(1_200);
      continue;
    }

    const manual = nodes.find(labelMatch("Connect Manually"));
    if (manual) {
      if (tapOnce("Connect Manually", "Connect Manually", manual)) await delay(1_500);
      continue;
    }

    // Intro step. Matched last so an onboarding "Continue" never shadows a more
    // specific control on a later screen.
    const introContinue = nodes.find(labelMatch("Continue"));
    if (introContinue) {
      if (tapOnce("Continue", "Continue", introContinue)) await delay(1_500);
      else await delay(1_000);
      continue;
    }

    if (Date.now() > deadline) {
      const labels = [
        ...new Set(nodes.map((node) => (node.AXLabel ?? "").trim()).filter(Boolean)),
      ];
      throw new Error(
        `onboarding never reached chat; on screen: ${labels.slice(0, 30).join(" | ") || "(no labels)"}`,
      );
    }

    // Nothing recognised: the next control may be below the fold.
    run(axe, ["gesture", "scroll-up", "--udid", sim], { allowFailure: true });
    await delay(1_000);
  }
}

async function stillAt(burstAt, offsetMs, name) {
  const wait = burstAt + offsetMs - Date.now();
  if (wait > 0) await delay(wait);
  screenshot(name);
}

async function driveScenario(index) {
  const scenarioId = index + 1;
  startRecording(`scenario-${scenarioId}-${phase}`);
  await sendMessage(`PROOF-SCENARIO-${scenarioId}`);

  // Wait for the critical burst, then sample inside the contrast window.
  // The reveal catch-up caps a single-burst fade at ~0.4 s, so the first still
  // is fired immediately on detection (poll + capture latency lands mid-fade);
  // the later stills are same-arm settled controls. Videos carry the full window.
  let burstAt = null;
  const deadline = Date.now() + 90_000;
  for (;;) {
    const { scenarios } = await proofState();
    burstAt = scenarios[String(scenarioId)]?.burstAt;
    if (burstAt) break;
    if (Date.now() > deadline) throw new Error(`scenario ${scenarioId}: burst never observed`);
    await delay(30);
  }
  screenshot(`scenario-${scenarioId}-${phase}-contrast`);

  if (scenarioId === 2) {
    // Burst B (the heading) lands S2_HOLD_MS after burst A, inside the fade
    // window; capture it the same immediate way.
    let secondBurstAt = null;
    const secondDeadline = Date.now() + 30_000;
    for (;;) {
      const { scenarios } = await proofState();
      secondBurstAt = scenarios["2"]?.secondBurstAt;
      if (secondBurstAt) break;
      if (Date.now() > secondDeadline) throw new Error("scenario 2: second burst never observed");
      await delay(30);
    }
    screenshot(`scenario-2-${phase}-heading-contrast`);
    await stillAt(secondBurstAt, 250, `scenario-2-${phase}-heading+250ms`);
  } else {
    await stillAt(burstAt, 350, `scenario-${scenarioId}-${phase}-burst+350ms`);
    await stillAt(burstAt, 1050, `scenario-${scenarioId}-${phase}-burst+1050ms`);
  }

  // Let the reply finish, hold a beat, then capture the settled transcript.
  const doneDeadline = Date.now() + 90_000;
  for (;;) {
    const { scenarios } = await proofState();
    if (scenarios[String(scenarioId)]?.doneAt) break;
    if (Date.now() > doneDeadline) throw new Error(`scenario ${scenarioId}: never completed`);
    await delay(250);
  }
  await delay(1200);
  screenshot(`scenario-${scenarioId}-${phase}-settled`);
  await stopRecording();
  await delay(800);
}

async function main() {
  // The boot is the longest single stall (~5 min on a hosted runner) and it does
  // not depend on the gateway or on the first `run-node` TypeScript build, so
  // start it first and let it overlap both.
  note("booting simulator (in parallel with gateway start)");
  startSimBoot();

  configureProfile();
  await startMock();
  await startGateway();
  const makeSetupCode = () => {
    const code = openclaw("qr", "--setup-code-only", "--url", `ws://127.0.0.1:${gatewayPort}`)
      .split("\n")
      .at(-1);
    if (!code) throw new Error("could not create a setup code");
    return code;
  };
  // Warm the run-node dist build here (in parallel with the sim boot); the
  // code itself is discarded because it would expire before entry completes.
  makeSetupCode();

  waitForSimBoot();
  note("simulator booted; installing app");
  simctl("install", sim, appPath);
  note("app installed");
  await pairThroughOnboarding(makeSetupCode);

  // Reduce Motion must be off for the fade to be observable at all.
  run(
    "xcrun",
    ["simctl", "spawn", sim, "defaults", "write", "com.apple.Accessibility", "ReduceMotionEnabled", "-bool", "NO"],
    { allowFailure: true },
  );

  // Keep the software keyboard behaviour stable across the relaunch.
  run("xcrun", ["simctl", "shutdown", sim], { allowFailure: true });
  const keyboardPrefs = path.join(
    homedir(),
    "Library/Developer/CoreSimulator/Devices",
    sim,
    "data/Library/Preferences/com.apple.keyboard.preferences.plist",
  );
  for (const key of ["HardwareKeyboardLastSeen", "AutomaticMinimizationEnabled"]) {
    run("plutil", ["-replace", key, "-bool", "NO", keyboardPrefs], { allowFailure: true });
  }
  bootSim();
  simctl(
    "launch",
    "--terminate-running-process",
    sim,
    bundleId,
    "-AppleLanguages",
    "(en)",
    "-AppleLocale",
    "en_US",
  );
  // r19: on a loaded hosted runner the composer can take >60 s to appear after
  // the relaunch (slow state restore). Give it 3 min, and relaunch once more
  // before giving up.
  try {
    await waitForIdentifier("chat-message-input", 180_000);
  } catch {
    note("composer not visible 3 min after relaunch; relaunching app once");
    simctl(
      "launch",
      "--terminate-running-process",
      sim,
      bundleId,
      "-AppleLanguages",
      "(en)",
      "-AppleLocale",
      "en_US",
    );
    await waitForIdentifier("chat-message-input", 180_000);
  }
  // Same trap as in onboarding: the composer is in the tree before the gateway
  // link is live, so wait until the disconnected placeholder is gone.
  const connectedDeadline = Date.now() + 120_000;
  while (describeUi().some(labelMatch("Not connected yet"))) {
    if (Date.now() > connectedDeadline) throw new Error("gateway did not reconnect after relaunch");
    await delay(1_000);
  }
  note("relaunched with saved pairing; gateway connected");

  for (let index = 0; index < 3; index += 1) {
    await driveScenario(index);
  }

  const { scenarios } = await proofState();
  writeFileSync(path.join(outDir, "proof-state.json"), JSON.stringify({ scenarios }, null, 2));
  writeFileSync(
    path.join(outDir, "meta.json"),
    JSON.stringify(
      { phase, targetSha, bundleId, sim, mockPort, gatewayPort, scenarios, recordings },
      null,
      2,
    ),
  );
  note("done");
}

try {
  await main();
} catch (error) {
  note(`FAILED: ${error.message}`);
  // Dump diagnostics so we can see what screen the app was actually on.
  try {
    const ui = run(axe, ["describe-ui", "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    writeFileSync(path.join(outDir, "fail-describe-ui.json"), ui.stdout || ui.stderr || "(empty)");
  } catch (_) {}
  try {
    run(axe, ["screenshot", "--udid", sim, "--output", path.join(outDir, "fail-screen.png")], {
      timeoutMs: 30_000,
      allowFailure: true,
    });
  } catch (_) {}
  try {
    const apps = run("xcrun", ["simctl", "list", "apps", sim], { timeoutMs: 30_000, allowFailure: true });
    writeFileSync(path.join(outDir, "fail-installed-apps.txt"), apps.stdout || "");
  } catch (_) {}
  try {
    const proc = run("xcrun", ["simctl", "spawn", sim, "launchctl", "list"], { timeoutMs: 30_000, allowFailure: true });
    writeFileSync(path.join(outDir, "fail-launchctl.txt"), proc.stdout || "");
  } catch (_) {}
  await stopRecording();
  mock?.kill("SIGTERM");
  gateway?.kill("SIGTERM");
  process.exit(1);
}

mock?.kill("SIGTERM");
gateway?.kill("SIGTERM");
if (!process.env.IOS_SIM) {
  simctl("delete", sim);
}
