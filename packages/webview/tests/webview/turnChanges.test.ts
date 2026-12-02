import { describe, expect, it } from "vitest";
import type { Message, MessageBlock, ToolBlock } from "../../src/types";
import {
  HEAD_TURN_KEY,
  collectTurnChanges,
  collectTurnChangesByTail,
  isInsideSessionFolders,
  undoTurnChangesPrompt,
} from "../../src/utils/turnChanges";

/**
 * 对话流每一轮末尾那条改动条的数据派生（spec desktop/desktop-session-rail.md
 * 「对话流本轮的改动条」）。
 *
 * 一条条用例都钉在一条会**变红**的规则上：少判成功、少累加、Write 不覆盖、
 * 轮边界切错、data 形状判错，改动条上的数字或行数就会对不上。
 */

let seq = 0;

/** 一次成功的 `Edit`：结果是增量，同路径要累加。 */
const edit = (
  filePath: string,
  linesAdded: number,
  linesRemoved: number,
  overrides: Partial<ToolBlock> = {},
): ToolBlock => ({
  type: "tool",
  name: "Edit",
  stage: "end",
  success: true,
  data: { filePath, linesAdded, linesRemoved },
  ...overrides,
});

/** 一次成功的 `Write`：结果是整体覆盖，行数不与之前的编辑相加。 */
const write = (
  filePath: string,
  linesAdded: number,
  linesRemoved: number,
): ToolBlock => ({
  type: "tool",
  name: "Write",
  stage: "end",
  success: true,
  data: { filePath, linesAdded, linesRemoved, type: "update" },
});

/**
 * 一个 `REPL` 块：核心工具收进 REPL 之后，写文件只以 `await tools.Write(...)` 的
 * 形式发生在脚本里，结果全在 `data.fileOps`（见 `utils/toolFileOps.ts`）。
 */
const repl = (
  fileOps: Array<{
    kind: "read" | "write";
    path: string;
    tool: string;
    additions?: number;
    deletions?: number;
  }>,
): ToolBlock => ({
  type: "tool",
  name: "REPL",
  stage: "end",
  success: true,
  data: { ok: true, stdout: [], fileOps },
});

const assistant = (...blocks: MessageBlock[]): Message => {
  seq += 1;
  return {
    id: `a-${seq}`,
    role: "assistant",
    blocks,
    timestamp: "2026-12-01T00:00:00.000Z",
  };
};

const user = (isMeta = false): Message => {
  seq += 1;
  return {
    id: `u-${seq}`,
    role: "user",
    blocks: [{ type: "text", content: `问题 ${seq}` }],
    timestamp: "2026-12-01T00:00:00.000Z",
    ...(isMeta ? { isMeta: true } : {}),
  };
};

/** 一条不带任何工具块的助手回复（这一轮没改文件）。 */
const reply = (): Message => assistant({ type: "text", content: "改好了" });

describe("collectTurnChanges", () => {
  it("整段对话流都没有写文件的调用：没有改动", () => {
    expect(collectTurnChanges([])).toEqual([]);
    expect(collectTurnChanges([user(), reply()])).toEqual([]);
  });

  it("只改了一个文件：一行，带工具报的增删行", () => {
    expect(
      collectTurnChanges([user(), assistant(edit("src/main.ts", 12, 3))]),
    ).toEqual([{ path: "src/main.ts", additions: 12, deletions: 3 }]);
  });

  it("核心工具收进 REPL：脚本里的嵌套写照样进改动条", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(
        repl([
          { kind: "read", path: "/w/src/a.ts", tool: "Read" },
          {
            kind: "write",
            path: "/w/src/a.ts",
            tool: "Edit",
            additions: 6,
            deletions: 2,
          },
          {
            kind: "write",
            path: "/w/src/b.ts",
            tool: "Write",
            additions: 12,
            deletions: 0,
          },
        ]),
      ),
    ]);
    expect(changes).toEqual([
      { path: "/w/src/a.ts", additions: 6, deletions: 2 },
      { path: "/w/src/b.ts", additions: 12, deletions: 0 },
    ]);
  });

  it("REPL 内同路径的 Edit 累加、Write 覆盖", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(
        repl([
          {
            kind: "write",
            path: "/w/a.ts",
            tool: "Edit",
            additions: 2,
            deletions: 1,
          },
          {
            kind: "write",
            path: "/w/a.ts",
            tool: "Edit",
            additions: 3,
            deletions: 0,
          },
          {
            kind: "write",
            path: "/w/a.ts",
            tool: "Write",
            additions: 9,
            deletions: 9,
          },
        ]),
      ),
    ]);
    expect(changes).toEqual([{ path: "/w/a.ts", additions: 9, deletions: 9 }]);
  });

  it("多个文件各一行，顺序按首次出现", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(edit("src/b.ts", 2, 1), edit("src/a.ts", 5, 0)),
      assistant(write("src/c.ts", 40, 0)),
    ]);
    expect(changes).toEqual([
      { path: "src/b.ts", additions: 2, deletions: 1 },
      { path: "src/a.ts", additions: 5, deletions: 0 },
      { path: "src/c.ts", additions: 40, deletions: 0 },
    ]);
  });

  it("同一文件被编辑多次：一行，增删行累加", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(edit("src/main.ts", 2, 1)),
      assistant(edit("src/main.ts", 3, 2), edit("src/main.ts", 1, 0)),
    ]);
    expect(changes).toEqual([
      { path: "src/main.ts", additions: 6, deletions: 3 },
    ]);
  });

  it("Write 覆盖同文件此前的累计", () => {
    // 先编辑 10/4，再整体覆盖成 3 行：这一行的总数是 3/0，不是 13/4。
    expect(
      collectTurnChanges([
        user(),
        assistant(edit("src/main.ts", 10, 4)),
        assistant(write("src/main.ts", 3, 0)),
      ]),
    ).toEqual([{ path: "src/main.ts", additions: 3, deletions: 0 }]);
  });

  it("Write 之后的编辑在 Write 的总数上继续累加", () => {
    expect(
      collectTurnChanges([
        user(),
        assistant(edit("src/main.ts", 99, 99)),
        assistant(write("src/main.ts", 5, 0)),
        assistant(edit("src/main.ts", 2, 1)),
      ]),
    ).toEqual([{ path: "src/main.ts", additions: 7, deletions: 1 }]);
  });

  it("失败或还没结束的调用不算", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(
        // 还在跑：行数还不作数
        edit("src/running.ts", 1, 1, { stage: "running" }),
        // 失败了：文件没改到
        edit("src/failed.ts", 9, 9, { success: false }),
        // 被拒时的错误块
        edit("src/rejected.ts", 4, 4, { success: false, error: "denied" }),
        // 真的改成了的那一个
        edit("src/ok.ts", 2, 1, { success: undefined }),
      ),
    ]);
    expect(changes).toEqual([
      { path: "src/ok.ts", additions: 2, deletions: 1 },
    ]);
  });

  it("只带 filePath、没有增删行数的块不算（Read / 老形态）", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(
        {
          type: "tool",
          name: "Read",
          stage: "end",
          success: true,
          data: { filePath: "src/read.ts" },
        },
        {
          // 老形态：没有结构化结果
          type: "tool",
          name: "Write",
          stage: "end",
          success: true,
        },
        {
          // 只有一半字段：形状对不上，不猜
          type: "tool",
          name: "Edit",
          stage: "end",
          success: true,
          data: { filePath: "src/half.ts", linesAdded: 3 },
        },
      ),
    ]);
    expect(changes).toEqual([]);
  });

  it("只算最后一条用户消息之后的改动", () => {
    const changes = collectTurnChanges([
      user(),
      assistant(edit("src/old.ts", 100, 50)),
      user(),
      assistant(edit("src/new.ts", 1, 2)),
    ]);
    expect(changes).toEqual([
      { path: "src/new.ts", additions: 1, deletions: 2 },
    ]);
  });

  it("isMeta 的用户消息不是轮的边界", () => {
    // 宿主塞进来的上下文不能把当前这一轮截断：两条都得算进去。
    const changes = collectTurnChanges([
      user(),
      assistant(edit("src/main.ts", 2, 0)),
      user(true),
      assistant(edit("src/main.ts", 3, 1)),
    ]);
    expect(changes).toEqual([
      { path: "src/main.ts", additions: 5, deletions: 1 },
    ]);
  });
});

describe("collectTurnChangesByTail", () => {
  it("每一轮各一条，挂在各自最后一条助手消息上", () => {
    const first = user();
    const firstTail = assistant(edit("src/a.ts", 1, 1));
    const trailing = reply();
    const second = user();
    const secondTail = assistant(write("src/b.ts", 4, 0));
    const messages = [first, firstTail, trailing, second, secondTail];

    expect(collectTurnChangesByTail(messages)).toEqual([
      {
        messageIndex: 2,
        // 轮的标识取轮首那条用户消息：这一轮的**末条**助手消息每来一条新消息
        // 就变，当不了展开态的 key。
        key: first.id,
        current: false,
        changes: [{ path: "src/a.ts", additions: 1, deletions: 1 }],
      },
      {
        messageIndex: 4,
        key: second.id,
        current: true,
        changes: [{ path: "src/b.ts", additions: 4, deletions: 0 }],
      },
    ]);
  });

  it("最后一轮没改文件时，上一轮不算当前轮", () => {
    const first = user();
    const messages = [
      first,
      assistant(edit("src/a.ts", 1, 0)),
      user(),
      reply(),
    ];
    // 当前轮（最后一段）没有写操作：它的条不渲染在列表末尾，上一轮的历史条
    // 也不能被当成当前轮的那一条。
    expect(collectTurnChangesByTail(messages)).toEqual([
      {
        messageIndex: 1,
        key: first.id,
        current: false,
        changes: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
      },
    ]);
    expect(collectTurnChanges(messages)).toEqual([]);
  });

  it("新一轮刚发出、助手还没回时，上一轮已经不是当前轮", () => {
    const first = user();
    // 新一轮到这里只有那条用户消息：它自己是当前轮（没有改动 ⇒ 不出条），所以
    // 上一轮的条此刻就该挂回它自己的轮尾，而不是先停在列表末尾、等第一条助手
    // 消息到达才跳位置（那一下跳就是用户看到的「先在消息上面、一秒后又到下面」）。
    const messages = [first, assistant(edit("src/a.ts", 1, 1)), user()];
    expect(collectTurnChangesByTail(messages)).toEqual([
      {
        messageIndex: 1,
        key: first.id,
        current: false,
        changes: [{ path: "src/a.ts", additions: 1, deletions: 1 }],
      },
    ]);
    expect(collectTurnChanges(messages)).toEqual([]);
  });

  it("没改文件的那一轮不出现", () => {
    const messages = [
      user(),
      assistant(edit("src/a.ts", 1, 0)),
      user(),
      reply(),
    ];
    expect(collectTurnChangesByTail(messages)).toHaveLength(1);
    expect(collectTurnChangesByTail(messages)[0].messageIndex).toBe(1);
  });

  it("没有用户消息的助手段也算一轮（转录被截断的首屏）", () => {
    const messages = [assistant(edit("src/a.ts", 1, 0)), reply()];
    expect(collectTurnChangesByTail(messages)).toEqual([
      {
        messageIndex: 1,
        key: HEAD_TURN_KEY,
        current: true,
        changes: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
      },
    ]);
  });

  it("用户消息没有 id 时用下标兜底，同一个轮段内始终是同一个标识", () => {
    // 宿主推来的老转录里可能没有 id：类型上它必填，运行时兜住即可。
    const messages = [
      {
        role: "user",
        blocks: [{ type: "text", content: "问题" }],
        timestamp: "2026-12-01T00:00:00.000Z",
      } as unknown as Message,
      assistant(edit("src/a.ts", 1, 0)),
      assistant(edit("src/b.ts", 2, 0)),
    ];
    const entries = collectTurnChangesByTail(messages);
    expect(entries).toHaveLength(1);
    expect(entries[0].key).toBe("turn-0");
    expect(entries[0].current).toBe(true);
  });
});

describe("undoTurnChangesPrompt", () => {
  it("说明作用范围并按文件逐行列出路径", () => {
    expect(
      undoTurnChangesPrompt([
        { path: "src/a.ts", additions: 1, deletions: 1 },
        { path: "src/b.ts", additions: 2, deletions: 0 },
      ]),
    ).toBe(
      [
        "撤销你上一轮对以下 2 个文件的改动，把它们恢复到之前的状态：",
        "- `src/a.ts`",
        "- `src/b.ts`",
      ].join("\n"),
    );
  });
});

describe("isInsideSessionFolders", () => {
  it("工作目录里的相对路径算在里面", () => {
    expect(isInsideSessionFolders("src/a.ts", ["/repo"])).toBe(true);
  });

  it("工作区外的绝对路径不算", () => {
    expect(isInsideSessionFolders("/tmp/scratch/a.ts", ["/repo"])).toBe(false);
  });

  it("附加目录里的也算在里面", () => {
    expect(
      isInsideSessionFolders("/shared/lib/b.ts", ["/repo", "/shared/lib"]),
    ).toBe(true);
  });

  it("同名前缀的兄弟目录不算：比的是整段路径，不是裸字符串前缀", () => {
    expect(isInsideSessionFolders("/repo-other/a.ts", ["/repo"])).toBe(false);
  });

  it("Windows 盘符路径不分大小写", () => {
    expect(isInsideSessionFolders("C:\\Repo\\src\\a.ts", ["c:/repo"])).toBe(
      true,
    );
  });

  it("根目录带尾斜杠一样算在里面", () => {
    expect(isInsideSessionFolders("/repo/src/a.ts", ["/repo/"])).toBe(true);
  });

  it("没有根目录时不判：老宿主没推附加目录、会话还没绑定", () => {
    expect(isInsideSessionFolders("/tmp/a.ts", [])).toBe(true);
  });

  it("以 ~ 开头的路径不判：家目录简写由宿主展开", () => {
    expect(isInsideSessionFolders("~/.wave/settings.json", ["/repo"])).toBe(
      true,
    );
  });

  it("工具报的绝对路径落在附加目录外时不算", () => {
    expect(
      isInsideSessionFolders("/tmp/scratch/a.ts", ["/repo", "/shared/lib"]),
    ).toBe(false);
  });
});
