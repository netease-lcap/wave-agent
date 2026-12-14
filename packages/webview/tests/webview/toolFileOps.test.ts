import { describe, expect, it } from "vitest";
import type { Message, MessageBlock, ToolBlock } from "../../src/types";
import { collectFileOpList, collectFileOps } from "../../src/utils/toolFileOps";

/**
 * 工具块 → 文件操作的展开（spec ui/message-rendering-system.md「工具块对宿主报的
 * 文件操作」）。
 *
 * 这一层是所有「这一个会话/这一轮动了哪些文件」的读法的唯一判据来源：顶层
 * `Read` / `Write` / `Edit` 一块一条，`REPL` 块按它 `data.fileOps` 里的嵌套调用
 * 展开。核心工具收进 REPL（`enableReplCoreTools`）之后写操作**只**出现在后者，
 * 所以这里的每条规则都会在真机上表现出来：漏一条，产出卡里就少一行。
 */

let seq = 0;

const block = (
  name: string,
  overrides: Partial<ToolBlock> = {},
): ToolBlock => ({
  type: "tool",
  name,
  stage: "end",
  success: true,
  ...overrides,
});

const message = (...blocks: MessageBlock[]): Message => {
  seq += 1;
  return {
    id: `m-${seq}`,
    role: "assistant",
    blocks,
    timestamp: "2026-12-01T00:00:00.000Z",
  };
};

/** 一个 `REPL` 块：`data.fileOps` 是运行时报上来的嵌套调用。 */
const repl = (
  fileOps: unknown,
  overrides: Partial<ToolBlock> = {},
): ToolBlock =>
  block("REPL", {
    data: { ok: true, stdout: [], fileOps },
    ...overrides,
  });

const writeOp = (
  path: string,
  tool: string,
  additions: number,
  deletions: number,
) => ({ kind: "write", path, tool, additions, deletions });

describe("collectFileOpList", () => {
  it("顶层 Write / Edit 各一条写，路径与增删量取工具报的那一份", () => {
    const ops = collectFileOpList([
      message(
        block("Write", {
          data: {
            type: "update",
            filePath: "src/a.ts",
            linesAdded: 4,
            linesRemoved: 2,
          },
        }),
        block("Edit", {
          data: { filePath: "src/b.ts", linesAdded: 1, linesRemoved: 0 },
        }),
      ),
    ]);
    expect(ops).toEqual([
      {
        kind: "write",
        path: "src/a.ts",
        tool: "Write",
        additions: 4,
        deletions: 2,
        overwrite: true,
      },
      {
        kind: "write",
        path: "src/b.ts",
        tool: "Edit",
        additions: 1,
        deletions: 0,
        overwrite: false,
      },
    ]);
  });

  it("顶层 Read 记一条读：路径取入参的 file_path", () => {
    const ops = collectFileOpList([
      message(
        block("Read", {
          parameters: JSON.stringify({ file_path: "src/read-me.ts" }),
          data: { type: "text", file: { filePath: "/abs/read-me.ts" } },
        }),
      ),
    ]);
    expect(ops).toEqual([
      {
        kind: "read",
        path: "src/read-me.ts",
        tool: "Read",
        overwrite: false,
      },
    ]);
  });

  it("REPL 块按嵌套调用展开：读、写都算，覆盖语义看调用的工具名", () => {
    const ops = collectFileOpList([
      message(
        repl([
          { kind: "read", path: "/w/src/a.ts", tool: "Read" },
          writeOp("/w/src/b.ts", "Edit", 2, 1),
          writeOp("/w/src/b.ts", "Write", 9, 9),
        ]),
      ),
    ]);
    expect(ops.map((op) => [op.kind, op.path, op.overwrite])).toEqual([
      ["read", "/w/src/a.ts", false],
      ["write", "/w/src/b.ts", false],
      ["write", "/w/src/b.ts", true],
    ]);
  });

  it("REPL 脚本自己失败时，已经成功的写照样报出来", () => {
    const ops = collectFileOpList([
      message(
        repl([writeOp("/w/src/a.ts", "Edit", 3, 0)], {
          // 运行时在脚本抛错时写的是 ok:false + error，fileOps 仍然有效。
          success: false,
          data: {
            ok: false,
            error: "boom",
            stdout: [],
            fileOps: [writeOp("/w/src/a.ts", "Edit", 3, 0)],
          },
        }),
      ),
    ]);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ path: "/w/src/a.ts", additions: 3 });
  });

  it("失败的调用不算：顶层块 success=false / data.error、REPL 项形状不对都跳过", () => {
    expect(
      collectFileOpList([
        message(
          block("Write", {
            success: false,
            data: { filePath: "src/a.ts", linesAdded: 1, linesRemoved: 1 },
          }),
          block("Edit", { data: { error: "no such file" } }),
          repl([{ kind: "write" }, { kind: "nope", path: "/w/x" }, 42]),
        ),
      ]),
    ).toEqual([]);
  });

  it("一个块一条：REPL 还没结束时没有 ops，但块本身仍被报出来", () => {
    const [entry] = collectFileOps([
      message(block("REPL", { stage: "running" })),
    ]);
    expect(entry).toMatchObject({ blockName: "REPL", settled: false, ops: [] });
  });

  it("REPL 块结束时即使脚本失败也算「块已完成」（写已经落盘）", () => {
    const [entry] = collectFileOps([
      message(
        block("REPL", {
          success: false,
          data: { ok: false, error: "boom", fileOps: [] },
        }),
      ),
    ]);
    expect(entry.settled).toBe(true);
  });

  it("Poll 块按后台脚本的结算结果展开：每次 eval 的 result.fileOps 都算", () => {
    // 把写交给后台脚本时，派发它的 REPL 块只有一张 asyncDispatched 回执，
    // 文件真正落在 Poll 块带回的结算结果里（宿主侧由 pollEventDataOf 组装）。
    const [entry] = collectFileOps([
      message(
        block("Poll", {
          data: {
            events: [
              {
                evalId: "e1",
                result: {
                  ok: true,
                  stdout: [],
                  fileOps: [writeOp("/w/src/a.ts", "Edit", 2, 1)],
                },
              },
              {
                evalId: "e2",
                result: {
                  ok: false,
                  error: "boom",
                  stdout: [],
                  fileOps: [writeOp("/w/src/b.ts", "Write", 5, 0)],
                },
              },
            ],
          },
        }),
      ),
    ]);
    expect(entry).toMatchObject({ blockName: "Poll", settled: true });
    expect(entry.ops.map((op) => [op.path, op.tool, op.overwrite])).toEqual([
      ["/w/src/a.ts", "Edit", false],
      ["/w/src/b.ts", "Write", true],
    ]);
  });

  it("Poll 还没有结算结果时不出 ops，但块本身仍报出来", () => {
    const [entry] = collectFileOps([
      message(block("Poll", { data: { events: [] } })),
    ]);
    expect(entry).toMatchObject({ blockName: "Poll", settled: true, ops: [] });
  });

  it("不碰文件的读/搜工具不进来", () => {
    expect(
      collectFileOps([
        message(
          block("Grep", { parameters: JSON.stringify({ pattern: "x" }) }),
          block("Bash", { parameters: JSON.stringify({ command: "ls" }) }),
        ),
      ]),
    ).toEqual([]);
  });
});
