#!/usr/bin/env node
/**
 * The SDK program this harness drives: one live `Agent`, one JSON line per
 * command from driver.mjs.
 *
 * Started through tsx so `../../../src/agent.js` resolves to TypeScript
 * source — edits in `src/` are live and `dist/` is never exercised (same
 * deal as `packages/agent-sdk/examples/`).
 */
import readline from "node:readline";

const { Agent } = await import(
  new URL("../../../src/agent.js", import.meta.url).href
);

const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");

const agent = await Agent.create({
  workdir: process.env.RUN_SDK_WORKDIR || undefined,
  permissionMode: process.env.RUN_SDK_PERMISSION_MODE || "bypassPermissions",
  callbacks: {
    // Stream the turn the way the CLI would, so `send` reads like a chat.
    onAssistantContentUpdated: ({ chunk }) => say({ ev: "chunk", chunk }),
  },
});

say({
  ev: "ready",
  workdir: process.cwd(),
  model: process.env.WAVE_MODEL ?? "(from settings / server)",
  permissionMode: process.env.RUN_SDK_PERMISSION_MODE || "bypassPermissions",
});

const head = (s, n) => {
  const t = String(s ?? "").replace(/\r/g, "");
  return t.length > n ? t.slice(0, n) + ` …(+${t.length - n} chars)` : t;
};

// The observable state after a turn: `agent.messages` is the public getter the
// tests assert on (tool `stage` / `success` prove a tool really ran or failed).
function render(messages) {
  const out = [];
  messages.forEach((m, i) => {
    out.push(`## ${i + 1} ${m.role}`);
    for (const b of m.blocks ?? []) {
      if (b.type === "text") {
        const t = String(b.content ?? "");
        // The SDK appends its own context as user messages (skill / subagent
        // listings, exec catalog). Collapse them so a transcript stays readable;
        // `req --save` still has every byte the model received.
        if (t.trimStart().startsWith("<system-reminder")) {
          out.push(
            `  [system-reminder ${t.length}B] ${head(t.replace(/\s+/g, " "), 100)}`,
          );
          continue;
        }
        out.push(head(t, 2000));
        continue;
      }
      if (b.type === "tool") {
        const ok = b.success === undefined ? "" : ` success=${b.success}`;
        out.push(`  ● ${b.name} stage=${b.stage}${ok}`);
        if (b.parameters) out.push(`    → ${head(b.parameters, 300)}`);
        if (b.result)
          out.push("    ← " + head(b.result, 800).split("\n").join("\n      "));
        continue;
      }
      out.push(`  [${b.type}]`);
    }
    out.push("");
  });
  return out.join("\n").trimEnd();
}

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    say({ ev: "error", text: "bad json: " + line.slice(0, 80) });
    continue;
  }
  try {
    if (msg.cmd === "send") {
      await agent.sendMessage(msg.text);
      say({ ev: "sent" });
    } else if (msg.cmd === "dump") {
      say({ ev: "dump", text: render(agent.messages) });
    } else if (msg.cmd === "quit") {
      break;
    } else {
      say({ ev: "error", text: "unknown cmd " + msg.cmd });
    }
  } catch (e) {
    say({ ev: "error", text: String(e?.stack ?? e) });
  }
}

// Skipping destroy() leaks background shells / MCP / LSP children and the
// process hangs instead of exiting (same rule as examples/*.ts).
await agent.destroy();
process.exit(0);
