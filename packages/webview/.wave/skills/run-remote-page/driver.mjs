#!/usr/bin/env node
/**
 * Drive the real remote page (packages/webview/remote) in real Chromium.
 *
 *   node packages/webview/.wave/skills/run-remote-page/driver.mjs \
 *     [--shots <dir>] [--viewport phone|desktop] [--rebuild] < cmds.txt
 *
 * The page is the shipped artefact, not a dev server: `remote/dist` stands in
 * for what the machine serves at `{serverUrl}/remote/`. The machine itself is
 * faked with a real WebSocket (`routeWebSocket`), so the shim runs its real
 * code path — it just talks to this file instead of a relay.
 *
 * stdin commands: launch | ss [file] | click <sel> | fill <sel> <text> |
 *                 type <text> | press <key> | text [sel] | eval <expr> |
 *                 relay <method> <json> | wait <ms> | quit
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import readline from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEBVIEW = path.resolve(SKILL_DIR, "../../.."); // packages/webview
const DIST = path.join(WEBVIEW, "remote", "dist");
const req = createRequire(path.join(WEBVIEW, "package.json"));

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf("--" + name);
  return i === -1 ? dflt : argv[i + 1];
};

const viewportName = arg("viewport", "phone");
const shotsDir =
  arg("shots", null) ?? path.join(os.tmpdir(), "run-remote-page-shots");
fs.mkdirSync(shotsDir, { recursive: true });

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const EMULATION =
  viewportName === "desktop"
    ? { viewport: { width: 1280, height: 900 } }
    : {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 3,
        userAgent: IPHONE_UA,
      };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

// ------------------------------------------------------------------ relay data
// What the fake machine answers. Shapes copied from the e2e fixtures — the same
// frames the daemon sends over the relay (see e2e/remote-session-switch.e2e.ts).
const SESSIONS = [
  {
    sessionId: "s-live",
    sessionCwd: "/repo/wave-agent",
    customTitle: "跑起来：远控页",
    lastActiveAt: new Date().toISOString(),
    isBusy: false,
  },
  {
    sessionId: "s-old",
    sessionCwd: "/repo/wave-agent",
    customTitle: "昨天那条会话",
    lastActiveAt: "2026-11-29T10:00:00.000Z",
    isBusy: false,
  },
];
const MESSAGES = {
  "s-live": [
    {
      id: "m1",
      role: "user",
      blocks: [{ type: "text", content: "远控页能跑起来吗？" }],
    },
    {
      id: "m2",
      role: "assistant",
      blocks: [
        {
          type: "text",
          content:
            "能：构建 remote/dist、起一个静态服务、用真 WebSocket 接住 shim，然后截图。",
        },
      ],
    },
  ],
  "s-old": [
    {
      id: "m3",
      role: "user",
      blocks: [{ type: "text", content: "先看看另一条会话" }],
    },
    {
      id: "m4",
      role: "assistant",
      blocks: [{ type: "text", content: "这条属于另一台机器。" }],
    },
  ],
};
const answers = {
  listDaemonSessions: { sessions: SESSIONS },
  getSessionInfo: {
    sessionId: "s-live",
    permissionMode: "default",
    tasks: [],
    backgroundTasks: [],
    isCompacting: false,
    isCommandRunning: false,
  },
  listPendingPermissions: { requests: [] },
  getWorkflowRuns: { runs: [] },
  getRecentWorkdirs: { dirs: [] },
  getConfiguredModels: { models: [], current: null },
  getSlashCommands: { commands: [] },
};

// ---------------------------------------------------------------- the browser
let server = null;
let browser = null;
let context = null;
let page = null;
let shotN = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function build() {
  const entry = path.join(DIST, "index.html");
  if (!argv.includes("--rebuild") && fs.existsSync(entry)) return;
  console.log("[driver] building remote/dist (node remote/build.mjs)");
  execFileSync(process.execPath, ["remote/build.mjs"], {
    cwd: WEBVIEW,
    stdio: "inherit",
  });
}

function serve() {
  server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = path.join(DIST, rel);
    if (!file.startsWith(DIST) || !fs.existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    });
    fs.createReadStream(file).pipe(response);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
  );
}

async function launch() {
  build();
  const port = await serve();
  const base = "http://127.0.0.1:" + port;
  const { chromium } = req("@playwright/test");
  browser = await chromium.launch({ args: ["--no-sandbox"] });
  context = await browser.newContext(EMULATION);
  page = await context.newPage();
  page.on("pageerror", (e) => console.error("[page error] " + e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[page console] " + m.text());
  });

  // Login state goes in before the app boots; the fake relay below is a REAL
  // WebSocket, so the shim exercises its production path (handshake, auth,
  // request/response) with no machine on the other end.
  await page.addInitScript(() => {
    window.localStorage.setItem("token", "probe-token");
  });
  await page.routeWebSocket(/\/relay\/probe$/, (ws) => {
    ws.onMessage((raw) => {
      let frame = {};
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame.type === "auth") {
        ws.send(JSON.stringify({ type: "auth_ok" }));
        return;
      }
      if (!frame.method) return;
      if (frame.method === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      let result;
      if (frame.method in answers) result = answers[frame.method];
      else if (frame.method === "getMessages") {
        result = {
          messages: MESSAGES[frame.sessionId] ?? [],
          contextUsagePercent: 3,
        };
      } else result = {};
      ws.send(
        JSON.stringify({ id: frame.id, method: "result", params: { result } }),
      );
    });
  });

  const socket = base.replace("http://", "ws://");
  await page.goto(
    base + "/index.html?ws=" + socket + "/relay/probe&host=probe",
  );
  await page
    .locator('[data-testid="message-input"]')
    .waitFor({ timeout: 20000 });
  console.log(
    `[driver] remote page up  viewport=${viewportName}  origin=${base}  shots=${shotsDir}`,
  );
}

async function shot(file) {
  const target =
    file ?? path.join(shotsDir, String(++shotN).padStart(2, "0") + ".png");
  await page.screenshot({ path: target });
  console.log("[driver] screenshot -> " + target);
}

async function command(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = trimmed.split(/\s+/)[0];
  const tail = trimmed.slice(cmd.length).trim();
  switch (cmd) {
    case "launch":
      await launch();
      break;
    case "ss":
      await shot(tail || null);
      break;
    case "click":
      await page.locator(tail).first().click();
      console.log("[driver] clicked " + tail);
      break;
    case "fill": {
      const i = tail.indexOf(" ");
      const sel = i === -1 ? tail : tail.slice(0, i);
      await page
        .locator(sel)
        .first()
        .fill(tail.slice(i + 1));
      console.log("[driver] filled " + sel);
      break;
    }
    case "type":
      await page.keyboard.type(tail);
      console.log("[driver] typed " + tail);
      break;
    case "press":
      await page.keyboard.press(tail);
      console.log("[driver] pressed " + tail);
      break;
    case "text": {
      const sel = tail || "body";
      const value = await page.locator(sel).first().innerText();
      console.log(value);
      break;
    }
    case "eval":
      console.log(JSON.stringify(await page.evaluate(tail)));
      break;
    case "relay": {
      const i = tail.indexOf(" ");
      const method = i === -1 ? tail : tail.slice(0, i);
      answers[method] = JSON.parse(tail.slice(i + 1));
      console.log("[driver] relay answer set: " + method);
      break;
    }
    case "wait":
      await sleep(Number(tail) || 500);
      console.log("[driver] waited " + (Number(tail) || 500) + "ms");
      break;
    case "quit":
      break;
    default:
      console.log("[driver] unknown command: " + cmd);
  }
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (line.trim() === "quit") break;
  try {
    await command(line);
  } catch (e) {
    console.error("[driver] " + cmd(line) + " failed: " + (e?.message ?? e));
  }
}

function cmd(line) {
  return line.trim().split(/\s+/)[0];
}

if (browser) await browser.close();
if (server) server.close();
console.log("[driver] quit");
