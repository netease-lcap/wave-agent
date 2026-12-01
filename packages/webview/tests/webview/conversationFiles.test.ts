import { describe, it, expect } from "vitest";
import type { Message, MessageBlock, ToolBlock } from "../../src/types";
import { collectConversationFiles } from "../../src/utils/conversationFiles";

// Browser-side string paths: the derivation never touches node's `path` module
// (the webview bundle has none), so separators stay `/` on every platform.
const WORKDIR = "/work/project";

function toolBlock(
  name: string,
  filePath: string,
  overrides: Partial<ToolBlock> = {},
): ToolBlock {
  return {
    type: "tool",
    name,
    stage: "end",
    success: true,
    parameters: JSON.stringify({ file_path: filePath }),
    ...overrides,
  };
}

/** 一次写文件调用的结构化结果（data；形状见 SDK 的 tools/resultData/{edit,write}.ts）。 */
function writeResult(
  filePath: string,
  linesAdded: number,
  linesRemoved: number,
  type?: "create" | "update",
) {
  return { filePath, linesAdded, linesRemoved, ...(type ? { type } : {}) };
}

let seq = 0;
function message(...blocks: MessageBlock[]): Message {
  seq += 1;
  return {
    id: `m-${seq}`,
    role: "assistant",
    blocks,
    timestamp: "2026-10-20T00:00:00.000Z",
  };
}

describe("collectConversationFiles", () => {
  it("lists files read, written and edited, newest first", () => {
    const files = collectConversationFiles(
      [
        message(toolBlock("Read", "src/a.ts")),
        message(toolBlock("Write", "src/b.ts")),
        message(toolBlock("Edit", "src/c.ts")),
      ],
      WORKDIR,
    );

    expect(files.map((f) => f.name)).toEqual(["c.ts", "b.ts", "a.ts"]);
    expect(files.map((f) => f.path)).toEqual([
      "src/c.ts",
      "src/b.ts",
      "src/a.ts",
    ]);
    expect(files.map((f) => f.absolutePath)).toEqual([
      "/work/project/src/c.ts",
      "/work/project/src/b.ts",
      "/work/project/src/a.ts",
    ]);
    expect(files.map((f) => f.displayPath)).toEqual([
      "src/c.ts",
      "src/b.ts",
      "src/a.ts",
    ]);
  });

  // 核心工具收进 REPL（`enableReplCoreTools`）之后，读/写都只发生在脚本里，顶层
  // 只有一个 `REPL` 块。列表（以及吃它的产出卡）必须从 `data.fileOps` 展开，
  // 否则整个列表恒为空、产出卡整卡不出现。
  it("lists files touched by a REPL script's nested calls", () => {
    const files = collectConversationFiles(
      [
        message(toolBlock("Read", "src/old.ts")),
        message({
          type: "tool",
          name: "REPL",
          stage: "end",
          success: true,
          data: {
            ok: true,
            stdout: [],
            fileOps: [
              { kind: "read", path: "/work/project/src/a.ts", tool: "Read" },
              {
                kind: "write",
                path: "/work/project/src/b.ts",
                tool: "Edit",
                additions: 3,
                deletions: 1,
              },
            ],
          },
        }),
      ],
      WORKDIR,
    );

    expect(files.map((f) => f.path)).toEqual([
      "/work/project/src/b.ts",
      "/work/project/src/a.ts",
      "src/old.ts",
    ]);
  });

  it("keeps one entry per file and moves a re-touched file to the front", () => {
    const files = collectConversationFiles(
      [
        // The same file hit twice, spelled absolutely then relatively: one row.
        message(toolBlock("Read", "/work/project/src/a.ts")),
        message(toolBlock("Write", "src/b.ts")),
        message(toolBlock("Edit", "src/a.ts")),
      ],
      WORKDIR,
    );

    expect(files.map((f) => f.absolutePath)).toEqual([
      "/work/project/src/a.ts",
      "/work/project/src/b.ts",
    ]);
    // The row keeps the spelling of its most recent hit.
    expect(files[0].path).toBe("src/a.ts");
  });

  it("skips calls that are still running, failed, or have no path", () => {
    const files = collectConversationFiles(
      [
        message(toolBlock("Read", "src/streaming.ts", { stage: "running" })),
        message(toolBlock("Read", "src/failed.ts", { success: false })),
        message(
          toolBlock("Edit", "ignored", { parameters: JSON.stringify({}) }),
        ),
        message(toolBlock("Read", "src/kept.ts")),
      ],
      WORKDIR,
    );

    expect(files.map((f) => f.name)).toEqual(["kept.ts"]);
  });

  it("ignores tools that are not about one file", () => {
    const files = collectConversationFiles(
      [
        message(toolBlock("Bash", "src/a.ts")),
        message(toolBlock("Grep", "src/a.ts")),
        message(toolBlock("Glob", "src/a.ts")),
      ],
      WORKDIR,
    );

    expect(files).toEqual([]);
  });

  it("leaves artifacts out: an artifact is a URL, not a file", () => {
    const files = collectConversationFiles(
      [
        message(
          toolBlock("Artifact", "docs/report.html", {
            result: "Artifact published: https://host/code/artifact/abc123",
          }),
        ),
      ],
      WORKDIR,
    );

    expect(files).toEqual([]);
  });

  it("marks only the files this conversation wrote, and sums their line counts", () => {
    const files = collectConversationFiles(
      [
        message(toolBlock("Read", "src/read-only.ts")),
        message(
          toolBlock("Write", "src/main.ts", {
            data: writeResult("src/main.ts", 12, 0, "create"),
          }),
        ),
        message(
          toolBlock("Edit", "src/main.ts", {
            data: writeResult("src/main.ts", 3, 1),
          }),
        ),
      ],
      WORKDIR,
    );

    const byName = new Map(files.map((f) => [f.name, f]));
    // 读过的文件仍在清单里（文件面板的口径不变），只是不算本会话的产出。
    expect(byName.get("read-only.ts")).toMatchObject({
      written: false,
      lines: undefined,
    });
    // 同一路径写两次：一次 Write、一次 Edit，增删数是两次的合计。
    expect(byName.get("main.ts")).toMatchObject({
      written: true,
      lines: { additions: 15, deletions: 1 },
    });
  });

  it("a Write starts the counts over; edits after it keep adding up", () => {
    const files = collectConversationFiles(
      [
        message(
          toolBlock("Edit", "src/a.ts", {
            data: writeResult("src/a.ts", 4, 2),
          }),
        ),
        message(
          toolBlock("Write", "src/a.ts", {
            data: writeResult("src/a.ts", 10, 7, "update"),
          }),
        ),
        message(
          toolBlock("Edit", "src/a.ts", {
            data: writeResult("src/a.ts", 1, 0),
          }),
        ),
      ],
      WORKDIR,
    );

    expect(files).toHaveLength(1);
    // Write 报的是整份文件的增量：覆盖掉此前两次编辑的累计，之后继续累加
    // （与对话流改动条同一条判据，spec 场景 63）。
    expect(files[0]).toMatchObject({
      written: true,
      lines: { additions: 11, deletions: 7 },
    });
  });

  it("keeps the counts unknown when the write reported none", () => {
    // 老形态 / 形状对不上的工具结果：文件确实写出来了，但不知道改了多少行。
    const files = collectConversationFiles(
      [message(toolBlock("Write", "src/a.ts"))],
      WORKDIR,
    );

    expect(files[0].written).toBe(true);
    expect(files[0].lines).toBeUndefined();
  });

  it("does not count a write that failed or is still running", () => {
    const files = collectConversationFiles(
      [
        message(
          toolBlock("Write", "src/a.ts", {
            stage: "running",
            data: writeResult("src/a.ts", 9, 0, "create"),
          }),
        ),
        message(
          toolBlock("Edit", "src/a.ts", {
            success: false,
            data: writeResult("src/a.ts", 9, 0),
          }),
        ),
        message(toolBlock("Read", "src/a.ts")),
      ],
      WORKDIR,
    );

    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      written: false,
      lines: undefined,
    });
  });

  it("shows the relative path when two files share a name", () => {
    const files = collectConversationFiles(
      [
        message(toolBlock("Write", "src/app/index.ts")),
        message(toolBlock("Read", "docs/app/index.ts")),
        message(toolBlock("Read", "src/unique.ts")),
      ],
      WORKDIR,
    );

    const nameByPath = new Map(files.map((f) => [f.displayPath, f.name]));
    expect(nameByPath.get("docs/app/index.ts")).toBe("docs/app/index.ts");
    expect(nameByPath.get("src/app/index.ts")).toBe("src/app/index.ts");
    // The unambiguous file keeps its bare name.
    expect(nameByPath.get("src/unique.ts")).toBe("unique.ts");
  });

  it("falls back to the raw spelling when there is no workdir", () => {
    const files = collectConversationFiles(
      [message(toolBlock("Read", "src/a.ts"))],
      undefined,
    );

    expect(files).toHaveLength(1);
    expect(files[0].absolutePath).toBe("src/a.ts");
    expect(files[0].path).toBe("src/a.ts");
    expect(files[0].displayPath).toBe("src/a.ts");
  });

  it("returns nothing for a conversation that touched no file", () => {
    expect(collectConversationFiles([], WORKDIR)).toEqual([]);
    expect(
      collectConversationFiles(
        [message({ type: "text", content: "hi" })],
        WORKDIR,
      ),
    ).toEqual([]);
  });
});
