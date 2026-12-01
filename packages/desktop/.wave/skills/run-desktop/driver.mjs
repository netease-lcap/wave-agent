#!/usr/bin/env node
/**
 * run-desktop driver — launch the real CodeWave IDE (Electron) and drive it.
 *
 *   node packages/desktop/.wave/skills/run-desktop/driver.mjs [--shots <dir>] [--fresh]
 *
 * One command per line on stdin:
 *   launch | ss [file] | text [selector] | click <selector> | fill <selector> <text>
 *   | press <key> | eval <expr> | url | quit
 *
 * Screenshots land in --shots (default: <tmp>/run-desktop-shots).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SKILL_DIR, "../../../../.."); // <repo>/packages/desktop/.wave/skills/run-desktop
const DESKTOP = path.join(REPO, "packages/desktop");

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : fallback;
}
const shotsDir = path.resolve(
  arg("shots", path.join(os.tmpdir(), "run-desktop-shots")),
);

const reqDesktop = createRequire(path.join(DESKTOP, "package.json"));
const reqWebview = createRequire(
  path.join(REPO, "packages/webview/package.json"),
);

let app = null;
let page = null;
let shotN = 0;

async function launch() {
  const { _electron } = reqWebview("@playwright/test");
  const electronPath = reqDesktop("electron");
  const env = { ...process.env };
  // Set whenever Electron runs a node script; with it the binary starts in node
  // mode instead of showing a window (scripts/dev.mjs does the same).
  delete env.ELECTRON_RUN_AS_NODE;

  // Headless Linux: the launch dies with a wall of "Process failed to launch!"
  // whose only real line is "Missing X server or $DISPLAY", buried in the
  // Playwright log. Say it before launching so the next agent doesn't read tea
  // leaves.
  if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    console.error(
      "[driver] no DISPLAY — re-run under: xvfb-run -a node <this driver>",
    );
  }

  // Do NOT redirect APPDATA/HOME to fake a profile on Windows: Electron 43
  // resolves appData through the Windows shell (not the env var) and dies with
  // "Failed to get 'appData' path". So this drives the app's own dev profile
  // (app.setPath("userData", appData/wave-desktop-dev) when unpackaged);
  // --fresh wipes it for a pristine run.
  //
  // Three explicit branches, not "darwin, else Windows": on Linux APPDATA is
  // undefined, so the old else-branch produced the relative path
  // "wave-desktop-dev" and --fresh deleted nothing while the real profile under
  // ~/.config kept its state. Linux resolves appData from XDG_CONFIG_HOME.
  const devUserData =
    process.platform === "darwin"
      ? path.join(
          process.env.HOME ?? "",
          "Library/Application Support/wave-desktop-dev",
        )
      : process.platform === "win32"
        ? path.join(process.env.APPDATA ?? "", "wave-desktop-dev")
        : path.join(
            process.env.XDG_CONFIG_HOME ||
              path.join(process.env.HOME ?? "", ".config"),
            "wave-desktop-dev",
          );
  if (process.argv.includes("--fresh")) {
    fs.rmSync(devUserData, { recursive: true, force: true });
  }

  app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--no-sandbox"],
    cwd: DESKTOP,
    env,
    timeout: 60000,
  });
  page = await app.firstWindow();
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[window error] " + m.text());
  });
  await page.waitForLoadState("domcontentloaded");
  await page.setViewportSize?.({ width: 1440, height: 900 }).catch(() => {});
  console.log("[driver] launched (userData=" + devUserData + ")");
}

async function shot(file) {
  fs.mkdirSync(shotsDir, { recursive: true });
  shotN += 1;
  const target = path.resolve(
    file ? file : path.join(shotsDir, String(shotN).padStart(2, "0") + ".png"),
  );
  await page.screenshot({ path: target });
  console.log("[driver] screenshot -> " + target);
}

const hands = {
  async launch() {
    await launch();
  },
  async ss(file) {
    await shot(file);
  },
  async text(selector) {
    const out = selector
      ? await page.locator(selector).first().innerText()
      : await page.evaluate(() => document.body.innerText);
    console.log(
      out
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 6000),
    );
  },
  async click(selector) {
    await page.locator(selector).first().click();
    await page.waitForTimeout(400);
    console.log("[driver] clicked " + selector);
  },
  async fill(rest) {
    const i = rest.indexOf(" ");
    if (i < 0) throw new Error("usage: fill <selector> <text>");
    await page
      .locator(rest.slice(0, i))
      .first()
      .fill(rest.slice(i + 1));
    console.log("[driver] filled");
  },
  async wait(ms) {
    await page.waitForTimeout(Number(ms || 1000));
    console.log("[driver] waited " + ms + "ms");
  },
  async press(key) {
    await page.keyboard.press(key);
    await page.waitForTimeout(400);
    console.log("[driver] pressed " + key);
  },
  async eval(expr) {
    const out = await page.evaluate(expr);
    console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
  },
  async url() {
    console.log(page.url());
  },
  async quit() {
    if (app) {
      try {
        await app.close();
      } catch {}
    }
    console.log("[driver] quit");
    process.exit(0);
  },
};

const rl = readline.createInterface({ input: process.stdin, terminal: false });
for await (const line of rl) {
  const cmd = line.trim();
  if (!cmd || cmd.startsWith("#")) continue;
  const i = cmd.indexOf(" ");
  const name = i < 0 ? cmd : cmd.slice(0, i);
  const rest = i < 0 ? "" : cmd.slice(i + 1);
  const handler = hands[name];
  if (!handler) {
    console.log("[driver] unknown command: " + name);
    continue;
  }
  try {
    await handler(rest);
  } catch (e) {
    console.log(
      "[driver] error: " + (e instanceof Error ? e.message : String(e)),
    );
  }
}
if (app) {
  try {
    await app.close();
  } catch {}
}
