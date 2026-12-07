import { describe, it, expect, beforeEach, vi } from "vitest";
import { join } from "path";
import { homedir } from "os";

// session.ts 的落盘路径全走 fs.promises 与 PathEncoder / JsonlHandler：这三样在
// 单测里一律换成假的（本机上的 ~/.wave/projects 是用户的真实目录）。
vi.mock("fs", () => ({
  createReadStream: vi.fn(),
  createWriteStream: vi.fn(),
  promises: {
    access: vi.fn(),
    mkdir: vi.fn(),
    readdir: vi.fn(),
    stat: vi.fn(),
    unlink: vi.fn(),
    rmdir: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    appendFile: vi.fn(),
  },
}));

vi.mock("../../src/utils/execFileHidden.js", () => ({
  execFileAsyncHidden: vi.fn(),
}));

vi.mock("../../src/utils/pathEncoder.js", () => ({ PathEncoder: vi.fn() }));
vi.mock("../../src/services/jsonlHandler.js", () => ({
  JsonlHandler: vi.fn(),
}));

import {
  branchSessionTranscript,
  deriveBranchTitle,
} from "../../src/services/session.js";

const SESSION_DIR = join(homedir(), ".wave", "projects");
const WORKDIR = join(SESSION_DIR, "mock-workdir");

const messageLine = (id: string, timestamp: string, text: string) =>
  JSON.stringify({
    id,
    role: "user",
    blocks: [{ type: "text", content: text }],
    timestamp,
  });

describe("/branch：派生会话的标题", () => {
  it("用 <原标题> (Branch)，同名被占用时依次递增", () => {
    expect(deriveBranchTitle("重构登录", [])).toBe("重构登录 (Branch)");
    expect(deriveBranchTitle("重构登录", ["重构登录 (Branch)"])).toBe(
      "重构登录 (Branch 2)",
    );
    expect(
      deriveBranchTitle("重构登录", [
        "重构登录 (Branch)",
        "重构登录 (Branch 2)",
      ]),
    ).toBe("重构登录 (Branch 3)");
  });

  it("原标题自己带 (Branch N) 时先剥掉旧后缀，不叠成两层", () => {
    expect(deriveBranchTitle("重构登录 (Branch)", [])).toBe(
      "重构登录 (Branch)",
    );
    expect(
      deriveBranchTitle("重构登录 (Branch 2)", ["重构登录 (Branch)"]),
    ).toBe("重构登录 (Branch 2)");
  });

  it("原标题为空时退回 Untitled", () => {
    expect(deriveBranchTitle(undefined, [])).toBe("Untitled (Branch)");
    expect(deriveBranchTitle("   ", [])).toBe("Untitled (Branch)");
  });

  it("原标题是整段首条消息时按列表口径截断，不把整段话写进标题", () => {
    const long = "x".repeat(300);
    const title = deriveBranchTitle(long, []);
    expect(title).toBe("x".repeat(100) + "... (Branch)");
  });
});

describe("/branch：把转录复制成一条新会话", () => {
  const mockJsonlHandler = {
    generateSessionFilename: vi.fn(),
    createSession: vi.fn(),
    appendCustomTitle: vi.fn(),
  };
  const mockPathEncoder = {
    getProjectDirectory: vi.fn(),
    createProjectDirectory: vi.fn(),
  };

  const projectDir = {
    originalPath: "/mock/workdir",
    encodedName: "mock-workdir",
    encodedPath: WORKDIR,
    pathHash: undefined,
    isSymbolicLink: false,
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    const fs = await import("fs");
    vi.mocked(fs.promises.access).mockResolvedValue(undefined);
    vi.mocked(fs.promises.appendFile).mockResolvedValue(undefined);

    mockPathEncoder.getProjectDirectory.mockResolvedValue(projectDir);
    mockPathEncoder.createProjectDirectory.mockResolvedValue(projectDir);
    mockJsonlHandler.generateSessionFilename.mockImplementation(
      (sessionId: string) => sessionId + ".jsonl",
    );
    mockJsonlHandler.createSession.mockResolvedValue(undefined);
    mockJsonlHandler.appendCustomTitle.mockResolvedValue(undefined);

    const { PathEncoder } = await import("../../src/utils/pathEncoder.js");
    const { JsonlHandler } = await import("../../src/services/jsonlHandler.js");
    vi.mocked(PathEncoder).mockImplementation(function () {
      return mockPathEncoder as unknown as InstanceType<typeof PathEncoder>;
    });
    vi.mocked(JsonlHandler).mockImplementation(function () {
      return mockJsonlHandler as unknown as InstanceType<typeof JsonlHandler>;
    });
  });

  it("逐行照抄消息行，跳过 metadata 头与旧的 custom-title", async () => {
    const fs = await import("fs");
    const header = JSON.stringify({
      type: "metadata",
      workdir: "/mock/workdir",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const first = messageLine("m1", "2026-01-01T00:00:01.000Z", "你好");
    const second = messageLine("m2", "2026-01-01T00:00:02.000Z", "继续");
    const oldTitle = JSON.stringify({
      type: "custom-title",
      customTitle: "旧标题",
    });
    vi.mocked(fs.promises.readFile).mockResolvedValue(
      [header, first, second, oldTitle, ""].join("\n"),
    );

    const copied = await branchSessionTranscript(
      "source-id",
      "new-id",
      WORKDIR,
      "旧标题 (Branch)",
    );

    expect(copied).toBe(2);
    // 消息行是原文照抄：id、时间戳、块结构一个字节都不变。
    expect(vi.mocked(fs.promises.appendFile)).toHaveBeenCalledWith(
      join(WORKDIR, "new-id.jsonl"),
      first + "\n" + second + "\n",
      "utf8",
    );
    // 新文件是新文件：header 用派生时刻的现场值重写，标题单独落一条。
    expect(mockJsonlHandler.createSession).toHaveBeenCalledWith(
      join(WORKDIR, "new-id.jsonl"),
      expect.objectContaining({ workdir: WORKDIR }),
    );
    expect(mockJsonlHandler.appendCustomTitle).toHaveBeenCalledWith(
      join(WORKDIR, "new-id.jsonl"),
      "旧标题 (Branch)",
      "new-id",
    );
  });

  it("转录尾部被中断的残行跳过，不影响派生", async () => {
    const fs = await import("fs");
    const first = messageLine("m1", "2026-01-01T00:00:01.000Z", "你好");
    vi.mocked(fs.promises.readFile).mockResolvedValue(
      first + "\n" + '{"id":"m2","role":"use',
    );

    const copied = await branchSessionTranscript(
      "source-id",
      "new-id",
      WORKDIR,
      "t",
    );

    expect(copied).toBe(1);
    expect(vi.mocked(fs.promises.appendFile)).toHaveBeenCalledWith(
      join(WORKDIR, "new-id.jsonl"),
      first + "\n",
      "utf8",
    );
  });

  // ── 「从这条消息 Fork」的切点（spec ui/message-actions.md） ──
  //
  // 一轮 = 两次真人输入之间的全部消息。模型因为工具调用跑的几个来回，后续的
  // assistant 消息仍属于同一轮，切点必须一起带走，否则新会话里会留下一个只有
  // tool_use 没有结果的悬空调用。
  const assistantLine = (id: string, text: string) =>
    JSON.stringify({
      id,
      role: "assistant",
      blocks: [{ type: "text", content: text }],
      timestamp: "2026-01-01T00:00:03.000Z",
    });
  const twoTurns = () => [
    messageLine("u1", "2026-01-01T00:00:01.000Z", "第一个问题"),
    assistantLine("a1", "先看下代码"),
    assistantLine("a2", "结论是 A"),
    messageLine("u2", "2026-01-01T00:00:04.000Z", "第二个问题"),
    assistantLine("a3", "结论是 B"),
  ];

  const appendTarget = async () => {
    const fs = await import("fs");
    const call = vi.mocked(fs.promises.appendFile).mock.calls[0];
    return call?.[1];
  };

  it("切点是轮末那条回复时，只复制到它为止", async () => {
    const fs = await import("fs");
    const lines = twoTurns();
    vi.mocked(fs.promises.readFile).mockResolvedValue(lines.join("\n") + "\n");

    const copied = await branchSessionTranscript(
      "source-id",
      "new-id",
      WORKDIR,
      "t",
      undefined,
      "a2",
    );

    expect(copied).toBe(3);
    expect(await appendTarget()).toBe(lines.slice(0, 3).join("\n") + "\n");
  });

  // 点在轮中间（这一轮还没收尾）时，切点退到该轮最后一条消息：a1 后面还跟着
  // a2，两个都得带走。
  it("切点落在轮内时退到该轮结束，不留下悬空的工具调用", async () => {
    const fs = await import("fs");
    const lines = twoTurns();
    vi.mocked(fs.promises.readFile).mockResolvedValue(lines.join("\n") + "\n");

    const copied = await branchSessionTranscript(
      "source-id",
      "new-id",
      WORKDIR,
      "t",
      undefined,
      "a1",
    );

    expect(copied).toBe(3);
    expect(await appendTarget()).toBe(lines.slice(0, 3).join("\n") + "\n");
  });

  // 轮内注入的 `isMeta` 用户行（工具结果摘要、后台任务通知、记忆注入）在转录里
  // 也是 `role: "user"`，但它不是真人输入、不是轮边界：把它当边界会在这一轮中间
  // 切断，从 a1 派生就丢了后半段 a2。
  it("轮内的 meta 用户行不切轮，同一轮的后半段一起带走", async () => {
    const fs = await import("fs");
    const metaLine = JSON.stringify({
      id: "m1",
      role: "user",
      isMeta: true,
      blocks: [{ type: "text", content: "后台任务完成" }],
      timestamp: "2026-01-01T00:00:02.500Z",
    });
    const lines = [
      messageLine("u1", "2026-01-01T00:00:01.000Z", "跑一下测试"),
      assistantLine("a1", "先看下代码"),
      metaLine,
      assistantLine("a2", "结论是 A"),
      messageLine("u2", "2026-01-01T00:00:04.000Z", "下一个问题"),
    ];
    vi.mocked(fs.promises.readFile).mockResolvedValue(lines.join("\n") + "\n");

    const copied = await branchSessionTranscript(
      "source-id",
      "new-id",
      WORKDIR,
      "t",
      undefined,
      "a1",
    );

    expect(copied).toBe(4);
    expect(await appendTarget()).toBe(lines.slice(0, 4).join("\n") + "\n");
  });

  it("切点是用户消息时只留它自己（轮边界）", async () => {
    const fs = await import("fs");
    const lines = twoTurns();
    vi.mocked(fs.promises.readFile).mockResolvedValue(lines.join("\n") + "\n");

    const copied = await branchSessionTranscript(
      "source-id",
      "new-id",
      WORKDIR,
      "t",
      undefined,
      "u1",
    );

    expect(copied).toBe(1);
    expect(await appendTarget()).toBe(lines[0] + "\n");
  });

  it("切点不在转录里时明确报错，不派生半条会话", async () => {
    const fs = await import("fs");
    vi.mocked(fs.promises.readFile).mockResolvedValue(
      twoTurns().join("\n") + "\n",
    );

    await expect(
      branchSessionTranscript(
        "source-id",
        "new-id",
        WORKDIR,
        "t",
        undefined,
        "nope",
      ),
    ).rejects.toThrow(/Message not found in session source-id: nope/);
    expect(mockJsonlHandler.createSession).not.toHaveBeenCalled();
    expect(vi.mocked(fs.promises.appendFile)).not.toHaveBeenCalled();
  });

  it("会话文件不存在时明确报错，而不是派生出一条空会话", async () => {
    const fs = await import("fs");
    vi.mocked(fs.promises.access).mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );
    vi.mocked(fs.promises.readdir).mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    await expect(
      branchSessionTranscript("source-id", "new-id", WORKDIR, "t"),
    ).rejects.toThrow(/Session file not found: source-id/);
    expect(mockJsonlHandler.createSession).not.toHaveBeenCalled();
  });
});
