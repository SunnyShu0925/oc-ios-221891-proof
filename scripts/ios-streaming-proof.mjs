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
const openclaw = (...cliArgs) =>
  run("node", ["scripts/run-node.mjs", "--profile", profile, ...cliArgs], {
    timeoutMs: 600_000,
  }).stdout.trim();
const axeRun = (...axeArgs) => run(axe, [...axeArgs, "--udid", sim], { timeoutMs: 90_000 });

// AXe HID input can be interrupted on a slow hosted simulator ("Input stopped",
// FBSimulatorHIDSessionError.interrupted). AXe's own advice is to re-read the
// screen and retry, so wrap tap/gesture input with that retry.
const transientAxe = (result) =>
  /Input stopped|inputFailed|screen changed|screenChanged|refused|busy|timed out|Try again|inconsistent screen/i.test(
    `${result.stderr || ""}${result.stdout || ""}`,
  );

function axeInput(...axeArgs) {
  let last = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = run(axe, [...axeArgs, "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    if (result.status === 0) return result;
    last = `${result.stderr || ""}${result.stdout || ""}`;
    if (!transientAxe(result) || attempt === 4) break;
    run(axe, ["describe-ui", "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    run("sleep", ["2"], { allowFailure: true });
  }
  throw new Error(`axe ${axeArgs.slice(0, 4).join(" ")} failed:\n${last}`);
}

// type may have partially entered text before an interruption; clear the focused
// field (Cmd+A then Backspace) before retrying so the text is not duplicated.
function axeType(text) {
  let last = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0) {
      run(axe, ["key-combo", "--modifiers", "227", "--key", "4", "--udid", sim], { allowFailure: true });
      run(axe, ["key", "42", "--udid", sim], { allowFailure: true });
      run("sleep", ["1"], { allowFailure: true });
    }
    const result = run(axe, ["type", text, "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    if (result.status === 0) return result;
    last = `${result.stderr || ""}${result.stdout || ""}`;
    if (!transientAxe(result) || attempt === 4) break;
    run(axe, ["describe-ui", "--udid", sim], { timeoutMs: 90_000, allowFailure: true });
    run("sleep", ["2"], { allowFailure: true });
  }
  throw new Error(`axe type failed:\n${last}`);
}

function deviceBooted() {
  const out = run("xcrun", ["simctl", "list", "devices"], { timeoutMs: 30_000 }).stdout;
  return out.split("\n").some((line) => line.includes(sim) && line.includes("(Booted)"));
}

// First boot on a hosted runner pays a ~2 min data migration, so the default
// 120s spawn timeout kills bootstatus mid-boot (status=null). Give it room, and
// fall back to polling device state if bootstatus hangs after printing Finished.
function bootSim() {
  run("xcrun", ["simctl", "boot", sim], { allowFailure: true });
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
  const response = await fetch(`http://127.0.0.1:${mockPort}/proof-state`);
  return response.json();
}

// ------------------------------------------------------------------- simulator

let sim = process.env.IOS_SIM ?? "";
if (!sim) {
  sim = simctl(
    "create",
    `openclaw-streaming-proof-${phase}-${Date.now()}`,
    flag("device", "iPhone 17"),
  ).stdout.trim();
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

async function sendMessage(text) {
  await waitForIdentifier("chat-message-input");
  axeInput("tap", "--id", "chat-message-input");
  await delay(600);
  axeType(text);
  await delay(600);
  axeInput("tap", "--id", "chat-send-message");
  note(`sent "${text}"`);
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

// Drive the real onboarding flow by observing the screen instead of assuming a
// fixed order. Every branch is a real app control; nothing here injects pairing
// state. The loop exists because hosted-simulator HID input is flaky: a tap can
// land late or be dropped, so re-reading the screen and re-tapping is the only
// reliable way forward, and it removes the minute-long blind `--wait-timeout`
// stalls that dominated the earlier runs.
async function pairThroughOnboarding(setupCode) {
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

  const deadline = Date.now() + 300_000;
  const lastTap = new Map();
  let typedCode = false;

  const tapOnce = (key, label, node) => {
    const previous = lastTap.get(key) ?? 0;
    if (Date.now() - previous < 4_000) return false;
    lastTap.set(key, Date.now());
    const target = tapNode(node, label);
    note(`tapped ${key} (${target})`);
    return true;
  };

  for (;;) {
    let nodes = [];
    try {
      nodes = describeUi();
    } catch {
      nodes = [];
    }

    if (nodes.some(idMatch("chat-message-input"))) {
      note("paired through real onboarding");
      return;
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

    const apply = nodes.find(labelMatch("Apply"));
    if (apply) {
      tapOnce("Apply", "Apply", apply);
      await delay(2_500);
      continue;
    }

    const codeField = nodes.find((node) => (node.AXLabel ?? "").includes("Enter setup code"));
    if (codeField) {
      if (!typedCode) {
        typedCode = true;
        note("setup code field found");
        tapNode(codeField, codeField.AXLabel);
        await delay(800);
        axeType(setupCode);
        await delay(800);
        note("setup code entered");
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
  configureProfile();
  await startMock();
  await startGateway();
  const setupCode = openclaw("qr", "--setup-code-only", "--url", `ws://127.0.0.1:${gatewayPort}`)
    .split("\n")
    .at(-1);
  if (!setupCode) throw new Error("could not create a setup code");

  note("booting simulator");
  bootSim();
  note("simulator booted; installing app");
  simctl("install", sim, appPath);
  note("app installed");
  await pairThroughOnboarding(setupCode);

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
  await waitForIdentifier("chat-message-input");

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
