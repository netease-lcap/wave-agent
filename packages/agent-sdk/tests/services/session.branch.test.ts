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
