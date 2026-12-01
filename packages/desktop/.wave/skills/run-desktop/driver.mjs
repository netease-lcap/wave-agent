#!/usr/bin/env node
/**
 * run-desktop driver — launch the real CodeWave IDE (Electron) and drive it.
 *
 *   node packages/desktop/.wave/skills/run-desktop/driver.mjs [--shots <dir>] [--fresh] [--show]
 *
 * One command per line on stdin:
 *   launch | ss [file] | text [selector] | click <selector> | fill <selector> <text>
 *   | press <key> | eval <expr> | url | show | hide | quit
 *
 * Screenshots land in --shots (default: <tmp>/run-desktop-shots).
 *
 * The window launches quiet by default: off-screen, out of the taskbar, not
 * focusable, and the foreground goes straight back to whatever window the user
 * was in. Driving it works exactly the same (CDP does not need the window in
 * front, and screenshots stay valid off-screen) — see SKILL.md "静默启动".
 * `--show` keeps the old behaviour (window front and centre) for demos.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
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

// Quiet is the default: whoever is driving the app is usually an agent, and the
// human on this machine is usually using the *installed* app at the same time.
// A window in the middle of the screen that keeps the foreground for the whole
// run turns "verify this fix" into "get interrupted for five minutes".
// `--show` opts back into the old front-and-centre window (demos, screen shares).
const quietLaunch = !process.argv.includes("--show");

// Windows 的前台窗口是全局的：Electron 窗口一显示就把它抢走。记下启动前那个
// 窗口的 HWND，窗口出现后立刻把前台还回去（实测：之后的点击/截图都不再夺回去）。
// 非 Windows 没有这个全局前台概念，直接跳过。
//
// `Add-Type -TypeDefinition '<one line>'` and not a here-string: through
// -EncodedCommand a here-string gets parsed as script statements (measured:
// "Missing using directive"), while this quoting works.
const WIN32_TYPE = `$ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WaveForeground { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }'`;

function psEncoded(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function captureForeground() {
  if (process.platform !== "win32") return null;
  try {
    const hwnd = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        psEncoded(`${WIN32_TYPE}
[WaveForeground]::GetForegroundWindow().ToInt64()`),
      ],
      { encoding: "utf8", timeout: 20000 },
    ).trim();
    if (!/^\d+$/.test(hwnd) || hwnd === "0") {
      console.warn("[driver] no foreground window to hand back (" + hwnd + ")");
      return null;
    }
    return hwnd;
  } catch (e) {
    // Say it out loud: a silent failure here is invisible — the window still
    // leaves the screen, and only the "foreground goes back" half is missing.
    console.warn(
      "[driver] foreground lookup failed, will not hand back: " + e.message,
    );
    return null;
  }
}

// Spawned, not execFileSync: powershell takes ~0.7 s to start and blocking here
// would delay moving the window off-screen by the same amount.
function restoreForeground(hwnd) {
  if (!hwnd || process.platform !== "win32") return;
  try {
    const child = spawn(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        psEncoded(`${WIN32_TYPE}
[WaveForeground]::SetForegroundWindow([IntPtr]${hwnd})`),
      ],
      { stdio: "ignore" },
    );
    child.on("exit", (code) => {
      console.log(
        "[driver] foreground restored" +
          (code === 0 ? "" : " (exit " + code + ")"),
      );
    });
    child.unref();
  } catch {
    /* best effort — a failed restore must not fail the run */
  }
}

// Park the window off-screen, out of the taskbar and out of the alt-tab ring,
// and make it unable to take focus. Screenshots stay real: CDP captures the
// window's own surface, which Chromium keeps compositing while it is visible
// (measured: normal ~20 KB frames, page script keeps running, clicks land).
async function makeQuiet() {
  await app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.setSkipTaskbar(true);
      win.setFocusable(false);
      win.setPosition(-32000, -32000);
    }
  });
}

async function makeVisible() {
  await app.evaluate(({ BrowserWindow, screen }) => {
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    for (const win of BrowserWindow.getAllWindows()) {
      const [w, h] = win.getSize();
      win.setSkipTaskbar(false);
      win.setFocusable(true);
      win.setPosition(
        Math.max(0, Math.round((width - w) / 2)),
        Math.max(0, Math.round((height - h) / 2)),
      );
      win.show();
      win.focus();
    }
  });
}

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

  // Read before launching: this is the window the human is in right now.
  const foreground = quietLaunch ? captureForeground() : null;
  if (foreground) console.log("[driver] foreground hwnd=" + foreground);

  app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--no-sandbox"],
    cwd: DESKTOP,
    env,
    timeout: 60000,
  });
  page = await app.firstWindow();
  // The window has already taken the foreground (Electron shows and activates
  // it — nothing the driver can do about the first paint). Give it back first,
  // then park the window off-screen, so the whole interruption is ~1 s instead
  // of "until quit".
  if (quietLaunch) {
    restoreForeground(foreground);
    await makeQuiet();
  }
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[window error] " + m.text());
  });
  await page.waitForLoadState("domcontentloaded");
  await page.setViewportSize?.({ width: 1440, height: 900 }).catch(() => {});
  console.log(
    "[driver] launched (" +
      (quietLaunch
        ? "quiet: off-screen, taskbar-free, foreground handed back"
        : "visible") +
      ", userData=" +
      devUserData +
      ")",
  );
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
  async show() {
    await makeVisible();
    console.log("[driver] window shown");
  },
  async hide() {
    await makeQuiet();
    console.log("[driver] window hidden (off-screen)");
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
