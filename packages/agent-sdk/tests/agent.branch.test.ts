import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import { Agent } from "../src/agent.js";
import { branchSessionTranscript } from "../src/services/session.js";
import type { Message } from "../src/types/index.js";

vi.mock("fs/promises");
vi.mock("../src/services/session.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/services/session.js")>();
  return {
    ...actual,
    // 复制转录要落盘：这一层由 `session.branch.test.ts` 看住，这里只关心「三档
    // 各自做了什么」，所以把它换成计数桩。
    branchSessionTranscript: vi.fn(async () => 0),
    getFirstMessageContent: vi.fn(async () => "第一问"),
    listSessions: vi.fn(async () => []),
  };
});

const WORKDIR = path.resolve("/test/workdir");
/** 宿主为派生会话另建的那棵工作树（spec commands/branch-command.md）。 */
const FORK_WORKDIR = path.resolve("/test/fork-worktree");

/**
 * 直达引擎内部：`isLoading` 是`AIManager`的状态，这里只需要能摆成「正在跑一轮」，
 * 不必真跑一次模型请求（本仓不做真 LLM 测试）。
 */
type Internals = {
  aiManager: { isLoading: boolean };
  messageManager: {
    getMessages: () => unknown[];
    saveSession: () => Promise<void>;
  };
};

describe("/branch 派生之后当前会话怎么办（spec ui/message-actions.md 故事 3 场景 8）", () => {
  let activeAgent: Agent | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.readFile).mockResolvedValue("");
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (activeAgent) {
      await activeAgent.destroy();
      activeAgent = undefined;
    }
  });

  async function setup(busy: boolean) {
    const agent = await Agent.create({
      workdir: WORKDIR,
      permissionMode: "default",
    });
    activeAgent = agent;
    const internals = agent as unknown as Internals;
    // 把桩装上前先留一份真的读法：`addSystemReminder` 这类要按真实消息列表断言的
    // 用例靠它，否则只能读到那条假消息。
    const realGetMessages = internals.messageManager.getMessages.bind(
      internals.messageManager,
    ) as () => Message[];
    // 空对话那条闸门之外的分支才走得到，所以先摆一条消息。
    internals.messageManager.getMessages = () => [{ id: "u1" }];
    internals.messageManager.saveSession = vi.fn(async () => {});
    internals.aiManager.isLoading = busy;
    const restore = vi
      .spyOn(agent, "restoreSession")
      .mockResolvedValue(undefined);
    const abort = vi.spyOn(agent, "abortMessage").mockImplementation(() => {});
    return { agent, internals, restore, abort, realGetMessages };
  }

  it("`switch`（默认）：正在跑一轮时什么都不做，连转录都不复制", async () => {
    const { agent, restore, abort } = await setup(true);

    await expect(
      agent.branchSession(undefined, { upToMessageId: "a1" }),
    ).resolves.toBeNull();
    expect(branchSessionTranscript).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it("`switch`（默认）：空闲时复制转录并切过去——/branch 的既有行为不变", async () => {
    const { agent, restore, abort } = await setup(false);

    const created = await agent.branchSession(undefined, {
      upToMessageId: "a1",
    });

    expect(created).not.toBeNull();
    expect(branchSessionTranscript).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
  });

  it("`interrupt`：正在跑一轮时先中断再切，被中断的那一轮留在原对话里", async () => {
    const { agent, restore, abort } = await setup(true);

    const created = await agent.branchSession(undefined, {
      upToMessageId: "a1",
      mode: "interrupt",
    });

    expect(created).not.toBeNull();
    // 清待发队列、不续跑：那些消息属于原对话，不能带进派生会话。
    expect(abort).toHaveBeenCalledWith({
      clearQueue: true,
      resumeQueue: false,
    });
    expect(branchSessionTranscript).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("`detach`：只复制、把新 id 交回去，当前会话不换绑也不中断", async () => {
    const { agent, restore, abort } = await setup(true);

    const created = await agent.branchSession(undefined, {
      upToMessageId: "a1",
      mode: "detach",
    });

    expect(created).toMatchObject({ sessionId: expect.any(String) });
    expect(branchSessionTranscript).toHaveBeenCalledTimes(1);
    // 不切走、也不碰正在跑的那一轮：原对话照常跑完（桌面端与 daemon 型远控页
    // 自己另开一路承载新会话）。
    expect(restore).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it("`workdir`：派生会话的转录头与随后的 restore 都落到宿主给的那棵树上", async () => {
    const { agent, internals, restore } = await setup(false);

    const created = await agent.branchSession(undefined, {
      mode: "switch",
      workdir: FORK_WORKDIR,
    });

    expect(created).not.toBeNull();
    // 第 3 个参数就是 `branchSessionTranscript` 用的 workdir —— 派生会话的转录头
    // 按它写（归属记在新树上，源会话那棵一字不动）。
    expect(vi.mocked(branchSessionTranscript).mock.calls[0][2]).toBe(
      FORK_WORKDIR,
    );
    expect(restore).toHaveBeenCalledWith(expect.any(String), {
      workdir: FORK_WORKDIR,
    });
    expect(internals.aiManager.isLoading).toBe(false);
  });

  it("`workdir` + `detach`：只把目录交给新转录，当前会话照样不换绑", async () => {
    const { agent, restore } = await setup(false);

    await agent.branchSession(undefined, {
      mode: "detach",
      workdir: FORK_WORKDIR,
    });

    expect(vi.mocked(branchSessionTranscript).mock.calls[0][2]).toBe(
      FORK_WORKDIR,
    );
    expect(restore).not.toHaveBeenCalled();
  });

  it("不给 `workdir` 时仍用会话起点（老行为不变）", async () => {
    const { agent } = await setup(false);

    await agent.branchSession(undefined, { mode: "detach" });

    expect(vi.mocked(branchSessionTranscript).mock.calls[0][2]).toBe(WORKDIR);
  });

  it("`addSystemReminder`：写一条用户看不见的提醒，同一段文本不叠加", async () => {
    const { agent, realGetMessages } = await setup(false);

    expect(agent.addSystemReminder("派生提醒 PROBE")).toBe(true);
    // 同一段文本再发一次不再追加（宿主重挂/重发都安全）。
    expect(agent.addSystemReminder("派生提醒 PROBE")).toBe(false);

    const metas = realGetMessages().filter(
      (m) => m.role === "user" && m.isMeta === true,
    );
    expect(metas).toHaveLength(1);
    // 走的是 SessionStart `additionalContext` 同一条通道：包在 system-reminder 里。
    expect(JSON.stringify(metas[0])).toContain("派生提醒 PROBE");
    expect(JSON.stringify(metas[0])).toContain("system-reminder");
  });

  it("空对话三档一样：返回 null，什么都不做", async () => {
    const { agent, internals, restore } = await setup(false);
    internals.messageManager.getMessages = () => [];

    await expect(
      agent.branchSession(undefined, { mode: "detach" }),
    ).resolves.toBeNull();
    expect(branchSessionTranscript).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });
});
