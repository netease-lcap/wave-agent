#!/usr/bin/env node
/**
 * Launch the real VS Code Extension Development Host and shoot it.
 *
 *   node packages/vscode/.wave/skills/run-vscode/driver.mjs \
 *     [--shots <dir>] [--build] < cmds.txt
 *
 * One run = one VS Code session = the whole script on stdin. Inside the session
 * every `exec` runs against the production extension (the same `--extensionDevelopmentPath`
 * `pnpm vsce:run` uses) and screenshots are taken at the OS level, because the
 * VS Code API has no way to read pixels.
 *
 * stdin commands: launch | exec <commandId> [json args] | wait <ms> |
 *                 ss [file] | note <text> | quit
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Code.exe run with ELECTRON_RUN_AS_NODE set behaves like plain node: it tries
// to load the launch args as a module and dies before any window appears. Some
// shells on this machine export it, so strip it here rather than relying on it
// being absent.
delete process.env.ELECTRON_RUN_AS_NODE;

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(SKILL_DIR, "../../.."); // packages/vscode
const req = createRequire(path.join(PKG, "package.json"));

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf("--" + name);
  return i === -1 ? dflt : argv[i + 1];
};
const shotsDir =
  arg("shots", null) ?? path.join(os.tmpdir(), "run-vscode-shots");
const CDP_PORT = Number(arg("port", process.env.WAVE_RUN_CDP_PORT || 9333));
fs.mkdirSync(shotsDir, { recursive: true });

// Where the editor lives. WAVE_E2E_VSCODE wins (same knob as the e2e runner);
// otherwise the usual install paths, with the Windows one first.
const CANDIDATES = [
  process.env.WAVE_E2E_VSCODE,
  "C:/Program Files/Microsoft VS Code/Code.exe",
  "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
  "/usr/share/code/code",
  "/usr/local/bin/code",
].filter(Boolean);
const executable = CANDIDATES.find((p) => fs.existsSync(p));
if (!executable) {
  console.error(
    "No VS Code found — set WAVE_E2E_VSCODE to the editor executable.",
  );
  process.exit(1);
}

if (argv.includes("--build")) {
  const build = spawnSync("pnpm", ["run", "compile"], {
    cwd: PKG,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

// The extension host needs both the bundle and the CLI it spawns; a stale or
// missing `dist` is the most common reason a run "shows the old UI".
for (const required of ["dist/extension.cjs", "dist/wave-cli"]) {
  if (!fs.existsSync(path.join(PKG, required))) {
    console.error(
      "packages/vscode/" +
        required +
        " is missing — run pnpm vsce:build (or pass --build).",
    );
    process.exit(1);
  }
}

// ------------------------------------------------------------------- the plan
const plan = [];
let launched = false;
function record(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = trimmed.split(/\s+/)[0];
  const tail = trimmed.slice(cmd.length).trim();
  switch (cmd) {
    case "launch":
      launched = true;
      break;
    case "exec": {
      const i = tail.search(/\s+[[{]/);
      const commandId = i === -1 ? tail : tail.slice(0, i);
      const argsJson = i === -1 ? [] : JSON.parse(tail.slice(i));
      plan.push({ act: "exec", command: commandId, args: argsJson });
      break;
    }
    case "wait":
      plan.push({ act: "wait", ms: Number(tail) || 500 });
      break;
    case "ss":
      plan.push({ act: "ss", file: tail || "shot.png" });
      break;
    case "note":
      plan.push({ act: "note", text: tail });
      break;
    default:
      console.error("[run-vscode] unknown command: " + cmd);
  }
}
for await (const line of (await import("node:readline")).createInterface({
  input: process.stdin,
})) {
  if (line.trim() === "quit") break;
  record(line);
}
if (!launched) {
  console.error("[run-vscode] the script never called launch");
  process.exit(1);
}

// ------------------------------------------------------------------- the run
const { runTests } = req("@vscode/test-electron");
const profileDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "run-vscode-profile-"),
);
// Fresh profile = default window size, which leaves other windows peeking into
// the screenshot (capture is screen-wide). Ask for a maximized window instead.
fs.mkdirSync(path.join(profileDir, "User"), { recursive: true });
fs.writeFileSync(
  path.join(profileDir, "User", "settings.json"),
  JSON.stringify({ "window.newWindowDimensions": "maximized" }, null, 2),
);
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-vscode-ws-"));
fs.writeFileSync(
  path.join(workspaceDir, "README.md"),
  "# run-vscode workspace\n",
);
fs.writeFileSync(
  path.join(workspaceDir, "demo.ts"),
  "export const greet = (name: string) => `hi ${name}`;\n",
);
const planFile = path.join(os.tmpdir(), `run-vscode-plan-${process.pid}.json`);
fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));

console.log(
  `[run-vscode] launching ${executable}\n[run-vscode] workspace=${workspaceDir}\n[run-vscode] shots=${shotsDir}`,
);
try {
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: PKG,
    extensionTestsPath: path.join(SKILL_DIR, "spec.cjs"),
    extensionTestsEnv: {
      WAVE_RUN_PLAN: planFile,
      WAVE_RUN_SHOTS: shotsDir,
      WAVE_RUN_CDP_PORT: String(CDP_PORT),
    },
    launchArgs: [
      workspaceDir,
      "--new-window",
      "--disable-extensions",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      `--user-data-dir=${profileDir}`,
      // CDP on the workbench: screenshots come from Chromium instead of the OS
      // screen, so whatever else is frontmost does not end up in the picture.
      `--remote-debugging-port=${CDP_PORT}`,
    ],
  });
} catch (error) {
  console.error("[run-vscode] session failed: " + (error?.message ?? error));
  process.exit(1);
}
console.log("[run-vscode] done");
