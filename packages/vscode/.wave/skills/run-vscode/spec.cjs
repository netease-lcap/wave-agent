// The extension-host half of `run-vscode`. runTests loads this file as the
// "test extension" inside a real Extension Development Host, so every step runs
// against the production extension and the real workbench.
//
// It walks one JSON plan (written by driver.mjs): exec / wait / ss / note, and
// takes screenshots over CDP (driver passes --remote-debugging-port), so the
// picture is Chromium rendering the workbench — not whatever happens to be on
// top of the desktop.
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const SHOTS = process.env.WAVE_RUN_SHOTS || "";
const CDP = `http://127.0.0.1:${process.env.WAVE_RUN_CDP_PORT || "9333"}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function send(ws, id, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${method} timed out`)),
      20000,
    );
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

// The workbench is the only page target; its screenshot composites the webview
// (an out-of-process iframe) too, so this is the whole window as rendered.
async function capture(name) {
  if (!SHOTS) return false;
  fs.mkdirSync(SHOTS, { recursive: true });
  const target = path.join(SHOTS, name);
  const list = await (await fetch(CDP + "/json/list")).json();
  const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page)
    throw new Error(
      "CDP 里没有 page 目标（扩展宿主是不是没带 --remote-debugging-port？）",
    );
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener(
      "error",
      () => reject(new Error("CDP WebSocket 连接失败")),
      { once: true },
    );
  });
  try {
    const result = await send(ws, 1, "Page.captureScreenshot", {
      format: "png",
    });
    fs.writeFileSync(target, Buffer.from(result.data, "base64"));
  } finally {
    ws.close();
  }
  console.log(`[run-vscode] screenshot -> ${target}`);
  return true;
}

exports.run = async function run() {
  const plan = JSON.parse(fs.readFileSync(process.env.WAVE_RUN_PLAN, "utf8"));
  for (const step of plan) {
    try {
      if (step.act === "exec") {
        console.log(`[run-vscode] exec ${step.command}`);
        await vscode.commands.executeCommand(
          step.command,
          ...(step.args || []),
        );
      } else if (step.act === "wait") {
        await sleep(step.ms);
      } else if (step.act === "ss") {
        await capture(step.file);
      } else if (step.act === "note") {
        console.log(`[run-vscode] note: ${step.text}`);
      }
    } catch (error) {
      console.log(
        `[run-vscode] step failed (${step.act} ${step.command || ""}): ${error.message}`,
      );
    }
  }
};
