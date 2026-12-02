#!/usr/bin/env node
/**
 * run-cli driver — launch the real wave TUI in a ConPTY/pty and drive it.
 *
 *   node packages/code/.wave/skills/run-cli/driver.mjs --workdir <dir> [--live] [--steps '<json>']
 *
 * Reads one command per line from stdin:
 *   launch | send <text> | key <enter|esc|up|down|tab|ctrl+c> | frame [--save <file>]
 *   | wait-idle [--timeout ms] | quit
 *
 * Without --live the session gets a scripted model (a local OpenAI-compatible
 * endpoint), so no API key or login is needed: --steps is the script, one entry
 * per model turn, `{ text }` answers, `{ tool, args }` calls a tool.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SKILL_DIR, "../../../../.."); // <repo>/packages/code/.wave/skills/run-cli

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : fallback;
}
const live = process.argv.includes("--live");
const workdir = path.resolve(arg("workdir", process.cwd()));
const steps = JSON.parse(arg("steps", '[{"text":"HELLO-FROM-MOCK"}]'));
const cols = Number(arg("cols", 120));
const rows = Number(arg("rows", 40));

function loadPty() {
  const bases = [
    REPO + "/packages/desktop/package.json",
    REPO + "/package.json",
    REPO + "/packages/code/package.json",
  ];
  for (const base of bases) {
    try {
      return createRequire(base)("node-pty");
    } catch {}
  }
  throw new Error("node-pty not found — install it in the repo (pnpm i) first");
}

// ---------------------------------------------------------------- screen model
const ESC = "\u001b";
class Screen {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array(cols).fill(" "));
    this.x = 0;
    this.y = 0;
  }
  scroll() {
    this.grid.shift();
    this.grid.push(Array(this.cols).fill(" "));
  }
  put(ch) {
    if (this.x >= this.cols) {
      this.x = 0;
      this.y += 1;
    }
    if (this.y >= this.rows) {
      this.scroll();
      this.y = this.rows - 1;
    }
    this.grid[this.y][this.x] = ch;
    this.x += 1;
  }
  feed(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (c === ESC) {
        i = this.escape(chunk, i);
        continue;
      }
      if (c === "\r") {
        this.x = 0;
        continue;
      }
      if (c === "\n") {
        if (this.y === this.rows - 1) this.scroll();
        else this.y += 1;
        continue;
      }
      if (c === "\b") {
        this.x = Math.max(0, this.x - 1);
        continue;
      }
      if (c === "\t" || c === "\u0007" || c < " ") continue;
      this.put(c);
    }
  }
  escape(chunk, i) {
    const next = chunk[i + 1];
    if (next === "[") {
      let j = i + 2;
      let params = "";
      while (j < chunk.length && !/[A-Za-z]/.test(chunk[j])) {
        params += chunk[j];
        j += 1;
      }
      if (j >= chunk.length) return chunk.length;
      this.csi(params, chunk[j]);
      return j;
    }
    if (next === "]") {
      // OSC (`\x1b]0;title\x07`): skip to BEL
      const bel = chunk.indexOf("\u0007", i + 2);
      return bel === -1 ? chunk.length : bel;
    }
    return i + 1;
  }
  csi(params, final) {
    const n = params.split(";").map((p) => (p === "" ? undefined : Number(p)));
    // ECMA-48: a 0 parameter means "the default" for these. Terminals emit
    // [0;0H for "home" (the CLI's clear-screen sequence does), and taking the
    // 0 literally puts the cursor on row -1 — the next write then crashes.
    const at = (value, fallback = 1) =>
      value === undefined || value === 0 ? fallback : value;
    const first = at(n[0]);
    switch (final) {
      case "H":
      case "f":
        this.y = Math.min(this.rows - 1, at(n[0]) - 1);
        this.x = Math.min(this.cols - 1, at(n[1]) - 1);
        break;
      case "A":
        this.y = Math.max(0, this.y - first);
        break;
      case "B":
        this.y = Math.min(this.rows - 1, this.y + first);
        break;
      case "C":
        this.x = Math.min(this.cols - 1, this.x + first);
        break;
      case "D":
        this.x = Math.max(0, this.x - first);
        break;
      case "G":
        this.x = Math.min(this.cols - 1, first - 1);
        break;
      case "d":
        this.y = Math.min(this.rows - 1, first - 1);
        break;
      case "K": {
        const mode = n[0] ?? 0;
        const row = this.grid[this.y];
        if (mode === 2) row.fill(" ");
        else if (mode === 1) for (let x = 0; x <= this.x; x++) row[x] = " ";
        else for (let x = this.x; x < this.cols; x++) row[x] = " ";
        break;
      }
      case "J": {
        const mode = n[0] ?? 0;
        // 3 = erase the scrollback, which this fixed grid does not model; erasing
        // it as "everything below the cursor" (the old fallback) blanked the
        // screen on the CLI's \x1b[2J\x1b[3J clear.
        if (mode === 3) break;
        if (mode === 2) for (const row of this.grid) row.fill(" ");
        else if (mode === 1) {
          for (let y = 0; y < this.y; y++) this.grid[y].fill(" ");
          this.grid[this.y].fill(" ", 0, this.x + 1);
        } else
          for (let y = this.y + 1; y < this.rows; y++) this.grid[y].fill(" ");
        break;
      }
      case "X":
        // log-update erases the tail of an old frame with ECH, not 2K.
        for (let x = this.x; x < Math.min(this.cols, this.x + first); x++) {
          this.grid[this.y][x] = " ";
        }
        break;
      default:
        break; // SGR (m), cursor visibility (?25l), bracketed paste (?2004h), …
    }
  }
  text() {
    return this.grid
      .map((row) => row.join("").replace(/\s+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
}

// ------------------------------------------------------------- scripted model
function startMock() {
  let n = 0;
  const payload = (body) => {
    const used = (body.messages || []).filter((m) => m.role === "tool").length;
    const step = steps[Math.min(used, steps.length - 1)];
    const base = {
      id: "chatcmpl-" + n,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    if (!step.tool) {
      return {
        ...base,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: step.text },
            finish_reason: "stop",
          },
        ],
      };
    }
    return {
      ...base,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_" + n,
                type: "function",
                function: {
                  name: step.tool,
                  arguments: JSON.stringify(step.args ?? {}),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      if (!req.url.includes("/chat/completions")) {
        res.writeHead(404).end("{}");
        return;
      }
      n += 1;
      const p = payload(body);
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const choice = p.choices[0];
        const delta = choice.message.tool_calls
          ? {
              role: "assistant",
              tool_calls: choice.message.tool_calls.map((tc, i) => ({
                index: i,
                ...tc,
              })),
            }
          : { role: "assistant", content: choice.message.content };
        for (const d of [
          {
            ...p,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: null }],
          },
          {
            ...p,
            object: "chat.completion.chunk",
            choices: [
              { index: 0, delta: {}, finish_reason: choice.finish_reason },
            ],
          },
        ]) {
          res.write("data: " + JSON.stringify(d) + "\n\n");
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(p));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: server.address().port }),
    );
  });
}

// ------------------------------------------------------------------- the child
const KEY = {
  enter: "\r",
  esc: "\u001b",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  tab: "\t",
  "shift+tab": "\u001b[Z",
  "ctrl+c": "\u0003",
};

let child = null;
let screen = null;
let raw = "";
let lastDataAt = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch() {
  const pty = loadPty();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wave-run-cli-home-"));
  fs.mkdirSync(path.join(home, "AppData", "Roaming"), { recursive: true });
  fs.mkdirSync(path.join(home, "AppData", "Local"), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    // tsx trips DEP0205 and re-spawns node, so the flag has to ride NODE_OPTIONS;
    // otherwise the warning's two lines sit at the top of every frame.
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-deprecation"]
      .filter(Boolean)
      .join(" "),
  };
  let mock;
  if (!live) {
    mock = await startMock();
    env.WAVE_BASE_URL = "http://127.0.0.1:" + mock.port + "/v1";
    env.WAVE_API_KEY = "fixture";
    env.WAVE_MODEL = "mock-model";
  }
  screen = new Screen(cols, rows);
  child = pty.spawn(
    process.execPath,
    [
      REPO + "/node_modules/tsx/dist/cli.mjs",
      // Same tsconfig as `pnpm run wave`: it maps wave-agent-sdk to ../agent-sdk/src,
      // so edits in SDK source are live. Without it the CLI would silently load the
      // stale dist/ build instead.
      "--tsconfig",
      REPO + "/packages/code/tsconfig.dev.json",
      REPO + "/packages/code/src/index.ts",
      ...(arg("permission-mode")
        ? ["--permission-mode", arg("permission-mode")]
        : []),
    ],
    { name: "xterm-color", cols, rows, cwd: workdir, env },
  );
  child.onData((d) => {
    raw += d;
    lastDataAt = Date.now();
    screen.feed(d);
  });
  child.onExit(({ exitCode }) => {
    console.error("[driver] child exited " + exitCode);
  });
  await waitIdle(90000, 1200);
  console.log(
    "[driver] launched (home=" +
      home +
      (live ? ", live model" : ", scripted model") +
      ")",
  );
}

// Ink under tsx takes seconds to boot, so "quiet" alone returns before the
// first frame: require that something has actually been rendered.
function isBusy() {
  // A live turn always renders the abort hint (components/LoadingIndicator.tsx:
  // `Esc to abort`). The label is not a reliable signal: the focus view leaves
  // that row as a bare `✻` and names the activity in the message list, so
  // matching on "Thinking" alone reported every focus-view turn as finished.
  return screen.text().includes("to abort");
}
async function waitIdle(timeout = 15000, quiet = 1000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const settled = Date.now() - lastDataAt > quiet;
    if (raw.length > 0 && screen.text().length > 0 && settled && !isBusy())
      return true;
    await sleep(100);
  }
  console.error("[driver] wait-idle timed out; frame may be mid-render");
  return false;
}

const hands = {
  async launch() {
    await launch();
  },
  async send(text) {
    // One complete key event per write: a chunk with text+\r lands in Ink's
    // coalesced-Enter branch and behaves differently.
    child.write(text);
    await sleep(120);
    child.write("\r");
    await waitIdle(30000);
    console.log("[driver] sent: " + text);
  },
  async key(name) {
    const seq = KEY[name];
    if (!seq) throw new Error("unknown key: " + name);
    child.write(seq);
    await sleep(150);
    await waitIdle(15000);
  },
  async frame(rest) {
    const out = screen.text();
    const save = rest.startsWith("--save ") ? rest.slice(7).trim() : null;
    if (save) fs.writeFileSync(path.resolve(save), out + "\n");
    console.log(save ? "[driver] frame saved to " + save : out);
  },
  async raw() {
    console.log(raw.slice(-4000));
  },
  async "wait-idle"() {
    await waitIdle(Number(arg("timeout", 30000)));
    console.log("[driver] idle");
  },
  async quit() {
    if (child) {
      child.write(KEY["ctrl+c"]);
      await sleep(300);
      try {
        child.kill();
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
  const [name, ...rest] = cmd.split(" ");
  const handler = hands[name];
  if (!handler) {
    console.log("[driver] unknown command: " + name);
    continue;
  }
  try {
    await handler(rest.join(" "));
  } catch (e) {
    console.log(
      "[driver] error: " + (e instanceof Error ? e.message : String(e)),
    );
  }
}
if (child) {
  try {
    child.kill();
  } catch {}
}
