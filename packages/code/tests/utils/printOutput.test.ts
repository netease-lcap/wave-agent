import { test, expect, vi, afterEach } from "vitest";
import type { ToolBlockUpdateCallbackParams } from "wave-agent-sdk";
import {
  installStdoutGuard,
  PrintOutput,
  STDOUT_GUARD_MARKER,
  uninstallStdoutGuard,
} from "../../src/utils/printOutput.js";

/** Collects whatever the output writes, so nothing reaches the real stdout. */
function collector() {
  const chunks: string[] = [];
  return {
    chunks,
    write: (chunk: string) => void chunks.push(chunk),
    lines(): string[] {
      return chunks
        .join("")
        .split("\n")
        .filter((line) => line !== "");
    },
    json(): Record<string, unknown>[] {
      return this.lines().map((line) => JSON.parse(line));
    },
  };
}

function toolParams(
  overrides: Partial<ToolBlockUpdateCallbackParams> & { id: string },
): ToolBlockUpdateCallbackParams {
  return {
    messageId: "msg-1",
    stage: "running",
    name: "Bash",
    parameters: JSON.stringify({ command: "ls" }),
    ...overrides,
  } as ToolBlockUpdateCallbackParams;
}

const USAGES = [
  {
    prompt_tokens: 100,
    completion_tokens: 40,
    total_tokens: 140,
    model: "gpt-4",
    operation_type: "agent" as const,
    cache_read_input_tokens: 30,
  },
];

afterEach(() => {
  uninstallStdoutGuard();
  vi.restoreAllMocks();
});

test("json 模式只写一条 envelope，result 取最后一条助手消息的文本", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.assistantMessageAdded();
  output.contentDelta("msg-1", "第一段");
  output.assistantMessageAdded();
  output.contentDelta("msg-2", "最终答案");

  const envelope = output.result({
    sessionId: "session-1",
    durationMs: 1234,
    usages: USAGES,
  });

  expect(out.lines()).toHaveLength(1);
  expect(out.json()[0]).toEqual({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "最终答案",
    session_id: "session-1",
    num_turns: 2,
    duration_ms: 1234,
    usage: {
      prompt_tokens: 100,
      completion_tokens: 40,
      total_tokens: 140,
      cache_read_input_tokens: 30,
    },
    model_usage: {
      "gpt-4": {
        model: "gpt-4",
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        operations: { agent_calls: 1, compactions: 0 },
        cache_read_input_tokens: 30,
      },
    },
    tool_calls: [],
  });
  expect(envelope.result).toBe("最终答案");
});

test("结构化模式：诊断走 stderr，人读过程不打印", () => {
  const out = collector();
  const stderr = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(() => true);
  const output = new PrintOutput({ format: "json", write: out.write });

  output.diag("worktree kept\n");

  expect(out.chunks).toEqual([]);
  expect(stderr).toHaveBeenCalledWith("worktree kept\n");
});

test("text 模式：过程信息一个字都不打印，stdout 只有最终答案", () => {
  const out = collector();
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const output = new PrintOutput({ format: "text", write: out.write });

  output.assistantMessageAdded();
  // 推理只有 stream-json 会变成事件，text 模式里它不落地
  output.reasoningDelta("msg-1", "想一想");
  output.contentDelta("msg-1", "最终答案\n");
  output.toolUpdate(toolParams({ id: "call-1" }));
  output.diag("\nDeleting worktree ...\n");
  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  // stdout 上只有答案，且是一次写入
  expect(out.chunks).toEqual(["最终答案\n"]);
  // stderr 上只有诊断：没有 💭 / 📝 / 🔧 任何一种过程信息
  expect(stderr.join("")).toBe("\nDeleting worktree ...\n");
  expect(envelope.result).toBe("最终答案\n");
});

test("text 模式：答案没有结尾换行时补一个，空答案只有一个换行", () => {
  const out = collector();
  const output = new PrintOutput({ format: "text", write: out.write });

  output.assistantMessageAdded();
  output.contentDelta("msg-1", "没有换行的答案");
  output.result({ sessionId: "s", durationMs: 1, usages: [] });

  expect(out.chunks).toEqual(["没有换行的答案\n"]);

  const emptyOut = collector();
  const emptyOutput = new PrintOutput({
    format: "text",
    write: emptyOut.write,
  });
  emptyOutput.result({ sessionId: "s", durationMs: 1, usages: [] });

  expect(emptyOut.chunks).toEqual(["\n"]);
});

test("text 模式：运行失败时 stdout 是 Execution error（不带换行），不输出模型文本", () => {
  const out = collector();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const output = new PrintOutput({ format: "text", write: out.write });

  output.assistantMessageAdded();
  output.contentDelta("msg-1", "半截正文");
  output.error("HTTP 400 Bad Request: MODEL_NOT_ENABLED");
  output.assistantMessageAdded();
  output.assistantMessageDiscarded();
  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
    isError: true,
  });

  expect(envelope.is_error).toBe(true);
  // 逐字对齐 Claude Code：失败分支它**不补**结尾换行（成功分支才补）
  expect(out.chunks).toEqual(["Execution error"]);
});

test("作废的半截消息不计入 result 与 num_turns", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.assistantMessageAdded();
  output.contentDelta("msg-1", "半截");
  output.assistantMessageDiscarded();
  output.assistantMessageAdded();
  output.contentDelta("msg-2", "重试后的完整答案");

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.result).toBe("重试后的完整答案");
  expect(envelope.num_turns).toBe(1);
});

test("工具调用按 id 去重：重复的 running 不重复记一条", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.toolUpdate(toolParams({ id: "call-1" }));
  // onShortResultUpdate 会带着 running 再发一次
  output.toolUpdate(toolParams({ id: "call-1", shortResult: "输出" }));
  output.toolUpdate(
    toolParams({ id: "call-1", stage: "end", success: true, result: "输出" }),
  );

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.tool_calls).toEqual([
    { id: "call-1", name: "Bash", input: { command: "ls" }, success: true },
  ]);
});

test("只有 end 没有 running（权限拒绝）也要进序列", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.toolUpdate(
    toolParams({
      id: "call-denied",
      stage: "end",
      name: "Write",
      parameters: JSON.stringify({ file_path: "a.txt" }),
      success: false,
      error: "Permission denied",
    }),
  );

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.tool_calls).toEqual([
    {
      id: "call-denied",
      name: "Write",
      input: { file_path: "a.txt" },
      success: false,
      error: "Permission denied",
    },
  ]);
});

test("工具参数不是合法 JSON 时保留原始字符串", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.toolUpdate(toolParams({ id: "call-1", parameters: "not json" }));

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.tool_calls[0].input).toBe("not json");
});

test("可恢复错误块 + 有正文 → 仍算成功", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.assistantMessageAdded();
  output.error("Failed to compact conversation history");
  output.contentDelta("m1", "这里是回答");

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.is_error).toBe(false);
  expect(envelope.subtype).toBe("success");
  expect(envelope.errors).toEqual(["Failed to compact conversation history"]);
  expect(envelope.result).toBe("这里是回答");
});

test("错误块非空且无正文 → 判为运行失败（模型不可用这类不抛错的失败）", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.error("HTTP 400 Bad Request: MODEL_NOT_ENABLED");

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.subtype).toBe("error_during_execution");
  expect(envelope.is_error).toBe(true);
  expect("result" in out.json()[0]).toBe(false);
  expect(envelope.errors).toEqual(["HTTP 400 Bad Request: MODEL_NOT_ENABLED"]);
});

test("只有工具调用、没有正文且报错时同样判为失败", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.toolUpdate(toolParams({ id: "call-1", stage: "running" }));
  output.toolUpdate(toolParams({ id: "call-1", stage: "end", success: true }));
  output.error("upstream timeout");

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
  });

  expect(envelope.is_error).toBe(true);
  expect(envelope.tool_calls).toHaveLength(1);
});

test("运行失败时不出 result 字段，errors 必填", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.error("boom");

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
    isError: true,
  });

  expect(envelope.subtype).toBe("error_during_execution");
  expect(envelope.is_error).toBe(true);
  expect(envelope.result).toBeUndefined();
  expect(envelope.errors).toEqual(["boom"]);
  expect("result" in out.json()[0]).toBe(false);
});

test("成功且无错误时 envelope 不带 errors 字段", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });

  output.result({ sessionId: "s", durationMs: 1, usages: [] });

  expect("errors" in out.json()[0]).toBe(false);
});

test("stream-json：init 之前产生的事件被押后，init 仍是首行", () => {
  const out = collector();
  const output = new PrintOutput({ format: "stream-json", write: out.write });

  // 建 agent 阶段就会落事件（初始化失败的错误块走 onNoticeAdded）
  output.error("Failed to restore session");
  expect(out.lines()).toHaveLength(0);

  output.init({
    sessionId: "session-1",
    model: "gpt-4",
    cwd: "/repo",
    permissionMode: "dontAsk",
    tools: ["Bash"],
    skills: [],
    persistSession: true,
  });

  expect(
    out.json().map((event) => `${event.type}/${event.subtype ?? ""}`),
  ).toEqual(["system/init", "error/"]);
});

test("stream-json：没有 init（建 agent 就失败）时 result 照常写出", () => {
  const out = collector();
  const output = new PrintOutput({ format: "stream-json", write: out.write });

  output.error("Agent.create failed");
  output.result({ sessionId: "", durationMs: 5, usages: [], isError: true });

  const events = out.json();
  expect(events.map((event) => event.type)).toEqual(["error", "result"]);
  expect(events[1]).toMatchObject({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
  });
});

test("stream-json：init 在首位，事件按发生顺序，末行是 result", () => {
  const out = collector();
  const output = new PrintOutput({ format: "stream-json", write: out.write });

  output.init({
    sessionId: "session-1",
    model: "gpt-4",
    cwd: "/repo",
    permissionMode: "default",
    tools: ["Bash", "Read"],
    skills: ["probe"],
    persistSession: false,
  });
  output.assistantMessageAdded();
  output.reasoningDelta("msg-1", "想一想");
  output.contentDelta("msg-1", "答案");
  output.toolUpdate(toolParams({ id: "call-1" }));
  output.toolUpdate(toolParams({ id: "call-1", stage: "end", success: true }));
  output.error("工具报错");
  output.result({ sessionId: "session-1", durationMs: 9, usages: [] });

  const events = out.json();
  expect(events.map((event) => `${event.type}/${event.subtype ?? ""}`)).toEqual(
    [
      "system/init",
      "assistant/reasoning_delta",
      "assistant/content_delta",
      "tool/start",
      "tool/end",
      "error/",
      "result/success",
    ],
  );
  expect(events[0]).toEqual({
    type: "system",
    subtype: "init",
    skills: ["probe"],
    persist_session: false,
    session_id: "session-1",
    model: "gpt-4",
    cwd: "/repo",
    permission_mode: "default",
    tools: ["Bash", "Read"],
  });
  // 内容事件携带增量而不是累积快照
  expect(events[2]).toEqual({
    type: "assistant",
    subtype: "content_delta",
    message_id: "msg-1",
    delta: "答案",
  });
  expect(events[3]).toEqual({
    type: "tool",
    subtype: "start",
    message_id: "msg-1",
    tool_use_id: "call-1",
    name: "Bash",
    input: { command: "ls" },
  });
});

test("stream-json 不发 system/init 以外的元信息，json 模式不发任何事件", () => {
  const jsonOut = collector();
  const jsonOutput = new PrintOutput({
    format: "json",
    write: jsonOut.write,
  });
  jsonOutput.init({
    sessionId: "s",
    cwd: "/repo",
    permissionMode: "default",
    tools: [],
    skills: [],
    persistSession: true,
  });
  jsonOutput.contentDelta("msg-1", "答案");

  expect(jsonOut.chunks).toEqual([]);
});

test("stdout 守卫：非 JSON 行转到 stderr，JSON 行原样放行", () => {
  const stdout: string[] = [];
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    });
  const stderr = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(() => true);

  installStdoutGuard();
  process.stdout.write('{"type":"result"}\n');
  process.stdout.write("这是依赖库的 console.log\n");

  expect(stdout).toEqual(['{"type":"result"}\n']);
  expect(stderr).toHaveBeenCalledWith(
    `${STDOUT_GUARD_MARKER} 这是依赖库的 console.log\n`,
  );

  uninstallStdoutGuard();
  stdoutSpy.mockRestore();
});

test("--include-partial-messages：begin 先出、delta 跟着、start 在参数收齐之后", () => {
  const out = collector();
  const output = new PrintOutput({
    format: "stream-json",
    write: out.write,
    includePartialMessages: true,
  });
  output.init({
    sessionId: "s",
    cwd: "/repo",
    permissionMode: "default",
    tools: [],
    skills: [],
    persistSession: true,
  });

  output.toolUpdate(
    toolParams({
      id: "call-1",
      name: "Skill",
      stage: "start",
      parameters: undefined,
    }),
  );
  output.toolUpdate(
    toolParams({
      id: "call-1",
      name: "Skill",
      stage: "streaming",
      parameters: undefined,
      parametersChunk: '{"skill_name":',
    }),
  );
  output.toolUpdate(
    toolParams({
      id: "call-1",
      name: "Skill",
      stage: "streaming",
      parameters: undefined,
      parametersChunk: '"probe"}',
    }),
  );
  output.toolUpdate(
    toolParams({
      id: "call-1",
      name: "Skill",
      stage: "running",
      parameters: '{"skill_name":"probe"}',
    }),
  );
  output.toolUpdate(toolParams({ id: "call-1", stage: "end", success: true }));

  const tools = out.json().filter((event) => event.type === "tool");
  expect(tools.map((event) => event.subtype)).toEqual([
    "begin",
    "delta",
    "delta",
    "start",
    "end",
  ]);
  // begin 只有名字与 id：判定「技能是否被调用」不需要等参数
  expect(tools[0]).toEqual({
    type: "tool",
    subtype: "begin",
    message_id: "msg-1",
    tool_use_id: "call-1",
    name: "Skill",
  });
  // delta 按 id 走增量；把 input_delta 拼起来就是完整参数
  expect(tools.slice(1, 3).map((event) => event.input_delta)).toEqual([
    '{"skill_name":',
    '"probe"}',
  ]);
  expect(tools[3].input).toEqual({ skill_name: "probe" });
});

test("没开 --include-partial-messages：start / streaming 不产生任何事件", () => {
  const out = collector();
  const output = new PrintOutput({ format: "stream-json", write: out.write });
  output.init({
    sessionId: "s",
    cwd: "/repo",
    permissionMode: "default",
    tools: [],
    skills: [],
    persistSession: true,
  });

  output.toolUpdate(
    toolParams({
      id: "call-1",
      name: "Skill",
      stage: "start",
      parameters: undefined,
    }),
  );
  output.toolUpdate(
    toolParams({ id: "call-1", stage: "streaming", parametersChunk: "x" }),
  );
  output.toolUpdate(toolParams({ id: "call-1" }));
  output.toolUpdate(toolParams({ id: "call-1", stage: "end", success: true }));

  const tools = out.json().filter((event) => event.type === "tool");
  expect(tools.map((event) => event.subtype)).toEqual(["start", "end"]);
});

test("执行前的那个 end（只带参数、不带 success）不算结束，也不抢 start 的位置", () => {
  const out = collector();
  const output = new PrintOutput({ format: "stream-json", write: out.write });
  output.init({
    sessionId: "s",
    cwd: "/repo",
    permissionMode: "default",
    tools: [],
    skills: [],
    persistSession: true,
  });

  // Messages 后端在内容块收尾时先发这一帧：参数收齐、还没执行
  output.toolUpdate(
    toolParams({ id: "call-1", stage: "end", parameters: '{"command":"ls"}' }),
  );
  output.toolUpdate(toolParams({ id: "call-1" }));
  output.toolUpdate(toolParams({ id: "call-1", stage: "end", success: true }));

  const tools = out.json().filter((event) => event.type === "tool");
  expect(tools.map((event) => event.subtype)).toEqual(["start", "end"]);
});

test("--max-turns 到限：error_max_turns + terminal_reason + num_turns 取上限", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });
  output.assistantMessageAdded();

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
    turnLimitReached: true,
    maxTurns: 3,
  });

  expect(envelope.subtype).toBe("error_max_turns");
  expect(envelope.is_error).toBe(true);
  expect(envelope.errors).toEqual(["Reached maximum number of turns (3)"]);
  expect(envelope.terminal_reason).toBe("max_turns");
  // 到限路径的 num_turns 是真正发起的请求次数（= 上限），不是 assistant 消息数
  expect(envelope.num_turns).toBe(3);
  expect(envelope.result).toBeUndefined();
});

test("--max-turns 到限（text）：stdout 是 CC 同款 Error: Reached max turns (N)", () => {
  const out = collector();
  const output = new PrintOutput({ format: "text", write: out.write });

  output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
    turnLimitReached: true,
    maxTurns: 2,
  });

  expect(out.chunks.join("")).toBe("Error: Reached max turns (2)\n");
});

test("没到限的成功运行不带 terminal_reason", () => {
  const out = collector();
  const output = new PrintOutput({ format: "json", write: out.write });
  output.assistantMessageAdded();

  const envelope = output.result({
    sessionId: "s",
    durationMs: 1,
    usages: [],
    maxTurns: 3,
  });

  expect(envelope.subtype).toBe("success");
  expect("terminal_reason" in envelope).toBe(false);
  expect(envelope.num_turns).toBe(1);
});
