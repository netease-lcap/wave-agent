#!/usr/bin/env node
/**
 * Drive a real `Agent` (packages/agent-sdk) from a scripted REPL.
 *
 *   node packages/agent-sdk/.wave/skills/run-agent-sdk/driver.mjs \
 *     --workdir <dir> [--steps '<json>'] [--permission-mode <mode>] [--live]
 *
 * Default is credentials-free: this process serves a local OpenAI-compatible
 * endpoint whose replies come from --steps, and the worker gets a fake HOME so
 * the machine's SSO token cannot take over. --live drops both and talks to the
 * real server with the real ~/.wave credentials.
 *
 * stdin commands: launch | send <text> | steps '<json>' | req [--save <file>] |
 *                 dump [--save <file>] | quit
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(SKILL_DIR, "../../.."); // packages/agent-sdk
const REPO = path.resolve(PKG, "../..");
const WORKER = path.join(SKILL_DIR, "worker.mjs");

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf("--" + name);
  return i === -1 ? dflt : args[i + 1];
};
const live = args.includes("--live");
const permissionMode = arg("permission-mode", "bypassPermissions");
let steps = JSON.parse(arg("steps", '[{"text":"HELLO-FROM-MOCK"}]'));

const workdir =
  arg("workdir", null) ??
  fs.mkdtempSync(path.join(os.tmpdir(), "run-sdk-work-"));
fs.mkdirSync(workdir, { recursive: true });

// ------------------------------------------------------------- scripted model
let lastRequest = null;
function startMock() {
  let n = 0;
  const payload = (body) => {
    // Pick the step by how many tool results the model has already seen, so a
    // retried request gets the same answer (the script is stateless).
    const used = (body.messages || []).filter((m) => m.role === "tool").length;
    const step = steps[Math.min(used, steps.length - 1)];
    const base = {
      id: "chatcmpl-" + n,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    if (step.tool) {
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
    }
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
      lastRequest = body;
      const p = payload(body);
      const choice = p.choices[0];
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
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
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: server.address().port }),
    ),
  );
}

// ------------------------------------------------------------------- the child
let child = null;
let mock = null;
let onEvent = () => {};

function launch() {
  const env = {
    ...process.env,
    // tsx trips DEP0205 and re-spawns node, so the flag has to ride NODE_OPTIONS.
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-deprecation"]
      .filter(Boolean)
      .join(" "),
    RUN_SDK_WORKDIR: workdir,
    RUN_SDK_PERMISSION_MODE: permissionMode,
  };
  if (!live) {
    // Fake HOME is what makes this credentials-free: with a real ~/.wave/auth.json
    // the SSO branch wins and WAVE_BASE_URL is ignored (configurationService).
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "run-sdk-home-"));
    env.HOME = home;
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(home, "AppData", "Local");
    fs.mkdirSync(env.APPDATA, { recursive: true });
    fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
    env.WAVE_BASE_URL = "http://127.0.0.1:" + mock.port + "/v1";
    env.WAVE_API_KEY = "fixture";
    env.WAVE_MODEL = "mock-model";
  }
  child = spawn(
    process.execPath,
    [REPO + "/node_modules/tsx/dist/cli.mjs", WORKER],
    {
      cwd: workdir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", (d) => {
    const t = String(d).trimEnd();
    if (t)
      console.error(
        t
          .split("\n")
          .map((l) => "[worker] " + l)
          .join("\n"),
      );
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("worker did not become ready in 60s")),
      60000,
    );
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        console.log("[worker raw] " + line);
        return;
      }
      if (ev.ev === "ready") {
        clearTimeout(timer);
        console.log(
          `[driver] agent ready  workdir=${ev.workdir}  model=${ev.model}  permissionMode=${ev.permissionMode}`,
        );
        resolve();
        return;
      }
      onEvent(ev);
    });
  });
}

let pending = null;

function summary(body) {
  const textOf = (c) =>
    typeof c === "string"
      ? c
      : Array.isArray(c)
        ? c
            .map((p) => (typeof p === "string" ? p : (p.text ?? `[${p.type}]`)))
            .join(" ")
        : "";
  const out = [
    `model=${body.model}  stream=${body.stream === true}  tools=${(body.tools ?? []).length}`,
  ];
  (body.messages ?? []).forEach((m, i) => {
    const size = textOf(m.content).length;
    const head = textOf(m.content).replace(/\s+/g, " ").slice(0, 120);
    out.push(
      `[${i}] ${m.role.padEnd(9)} ${String(size).padStart(6)}B  ${head}`,
    );
    if (m.tool_calls)
      out.push(
        `          tool_calls: ${m.tool_calls.map((t) => t.function?.name).join(", ")}`,
      );
  });
  return out.join("\n");
}

const takeSave = (rest) => {
  const i = rest.indexOf("--save");
  return i === -1 ? null : rest[i + 1];
};

async function command(line) {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  const tail = line.trim().slice(cmd.length).trim();
  switch (cmd) {
    case "launch": {
      if (!live) mock = await startMock();
      await launch();
      break;
    }
    case "send": {
      console.log("\n> " + tail);
      const done = new Promise((resolve) => (pending = resolve));
      child.stdin.write(JSON.stringify({ cmd: "send", text: tail }) + "\n");
      await done;
      console.log("");
      break;
    }
    case "steps": {
      steps = JSON.parse(tail);
      console.log(`[driver] scripted model now has ${steps.length} step(s)`);
      break;
    }
    case "req": {
      if (!lastRequest) {
        console.log(
          "[driver] no request yet (--live does not expose request bodies)",
        );
        break;
      }
      const save = takeSave(rest);
      if (save) {
        fs.writeFileSync(save, JSON.stringify(lastRequest, null, 2));
        console.log(`[driver] last request body -> ${save}`);
      } else {
        console.log(summary(lastRequest));
      }
      break;
    }
    case "dump": {
      const text = await new Promise((resolve) => {
        onEvent = (ev) => {
          if (ev.ev !== "dump") return;
          onEvent = defaultEvent;
          resolve(ev.text);
        };
        child.stdin.write(JSON.stringify({ cmd: "dump" }) + "\n");
      });
      const save = takeSave(rest);
      if (save) {
        fs.writeFileSync(save, text + "\n");
        console.log(`[driver] transcript -> ${save}`);
      }
      console.log(text);
      break;
    }
    case "quit": {
      child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 8000);
        child.on("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!child.killed) child.kill();
      if (mock) mock.server.close();
      console.log("[driver] quit");
      break;
    }
    default:
      console.log("[driver] unknown command: " + cmd);
  }
}

function defaultEvent(ev) {
  if (ev.ev === "chunk") {
    process.stdout.write(ev.chunk);
    return;
  }
  if (ev.ev === "sent") {
    if (pending) {
      const r = pending;
      pending = null;
      r();
    }
    return;
  }
  if (ev.ev === "error") {
    console.error("[worker error] " + ev.text);
    if (pending) {
      const r = pending;
      pending = null;
      r();
    }
  }
}
onEvent = defaultEvent;

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  await command(line);
}
if (child && !child.killed) child.kill();
if (mock) mock.server.close();
