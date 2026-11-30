/**
 * Scripted model server for driving the real CLI without an API key.
 *
 *   node mock-model.mjs <scenario.mjs> <port> <logDir>
 *
 * The scenario module exports `steps`: an array of
 *   { tool: "ReportFindings", args: {...}, id?: "call_1" }   -> the model calls a tool
 *   { text: "done" }                                          -> the model answers
 *
 * No state: the step is picked from how many `role: "tool"` messages the request
 * carries, so a fresh `wave` process always starts at step 0 and a retry inside
 * one turn lands on the same step.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const scenarioPath = path.resolve(process.argv[2]);
const PORT = Number(process.argv[3] || 8791);
const LOG_DIR = path.resolve(process.argv[4] || process.cwd());
const { steps } = await import(pathToFileURL(scenarioPath).href);

let n = 0;

function toolCall(i, step) {
  return {
    id: "chatcmpl-" + i,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: step.id ?? "call_" + i,
              type: "function",
              function: {
                name: step.tool,
                arguments: JSON.stringify(step.args),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  };
}

function text(i, step) {
  return {
    id: "chatcmpl-" + i,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: step.text },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

function plan(body) {
  const used = (body.messages || []).filter((m) => m.role === "tool").length;
  const step = steps[Math.min(used, steps.length - 1)];
  return step.tool ? toolCall(n, step) : text(n, step);
}

function chunks(payload) {
  const choice = payload.choices[0];
  const delta = choice.message.tool_calls
    ? {
        role: "assistant",
        tool_calls: choice.message.tool_calls.map((tc, i) => ({
          index: i,
          ...tc,
        })),
      }
    : { role: "assistant", content: choice.message.content };
  const base = {
    id: payload.id,
    object: "chat.completion.chunk",
    created: payload.created,
    model: payload.model,
  };
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
    },
  ];
}

http
  .createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      if (!req.url.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: "mock-model: unknown path " + req.url }),
        );
        return;
      }
      n += 1;
      // The request body is the real prompt the CLI assembled - system prompt,
      // tool catalog, hook output, everything. Read it when the question is
      // "did the agent actually get told X".
      fs.writeFileSync(
        path.join(LOG_DIR, "req-" + n + ".json"),
        JSON.stringify(body, null, 2),
      );
      const payload = plan(body);
      fs.writeFileSync(
        path.join(LOG_DIR, "resp-" + n + ".json"),
        JSON.stringify(payload, null, 2),
      );
      if (body.stream === true) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        for (const c of chunks(payload))
          res.write("data: " + JSON.stringify(c) + "\n\n");
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  })
  .listen(PORT, "127.0.0.1", () =>
    console.log("mock-model listening on " + PORT),
  );
