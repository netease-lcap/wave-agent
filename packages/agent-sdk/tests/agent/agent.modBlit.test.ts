import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Agent } from "../../src/agent.js";
import { SkillManager } from "../../src/managers/skillManager.js";
import { cleanupMetaOnlySessions } from "../../src/services/session.js";
import {
  MOD_LIMITS,
  type ModBlitArgs,
  type ModBlitResult,
  type ModRasterBlitRequest,
} from "../../src/types/mods.js";
import * as fs from "fs/promises";

vi.mock("fs/promises");
vi.mock("../../src/managers/aiManager.js");
vi.mock("../../src/managers/mcpManager.js");
vi.mock("../../src/managers/skillManager.js");
vi.mock("../../src/services/session.js");

const workdir = "/test/workdir";

/**
 * 一帧 1×1 的画布（这一层只搬帧，不校验内容；校验在 mods/runtime.ts）。
 *
 * `modId` 是归属：ModManager 在派下来之前就填好了。
 */
const args: ModBlitArgs & { modId: string } = {
  requestId: "p1",
  key: "estate",
  columns: 1,
  rows: 1,
  cells: "AQAAAAAAAAAAAAAAAAAA",
  modId: "todo:map",
};

/** `$.ui.blit` 的入口：mod 那边的调用经 ModManager 落到这里。 */
function sink(agent: Agent) {
  return (
    agent as unknown as {
      modManager: {
        blitSink?: (
          request: ModBlitArgs & { modId: string },
        ) => Promise<ModBlitResult>;
      };
    }
  ).modManager.blitSink;
}

describe("Agent 的 $.ui.blit 往返", () => {
  let activeAgent: Agent | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cleanupMetaOnlySessions).mockResolvedValue(0);
    vi.mocked(fs.readFile).mockResolvedValue("");
    vi.mocked(SkillManager.prototype.getAvailableSkills).mockReturnValue([]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (activeAgent) {
      await activeAgent.destroy();
      activeAgent = undefined;
    }
  });

  it("把帧交给宿主，回执到达后答 {}（这一帧画上了）", async () => {
    const requests: ModRasterBlitRequest[] = [];
    const agent = await Agent.create({
      workdir,
      callbacks: { onModBlit: (payload) => requests.push(payload) },
    });
    activeAgent = agent;

    const pending = sink(agent)!(args);
    expect(requests).toHaveLength(1);
    // 会话与 blitId 由引擎补上：宿主原样带回来才能配对。
    expect(requests[0]).toMatchObject({ ...args, sessionId: agent.sessionId });
    expect(requests[0].blitId).toBeTypeOf("string");

    agent.resolveModBlit(requests[0].blitId, {});
    await expect(pending).resolves.toEqual({});
  });

  it("尺寸省略时原样往下带（省了的那一半由画布那端按已挂载的判）", async () => {
    const requests: ModRasterBlitRequest[] = [];
    const agent = await Agent.create({
      workdir,
      callbacks: { onModBlit: (payload) => requests.push(payload) },
    });
    activeAgent = agent;

    const pending = sink(agent)!({
      requestId: "p1",
      key: "estate",
      cells: args.cells,
      modId: args.modId,
    });
    expect(requests[0].columns).toBeUndefined();
    expect(requests[0].rows).toBeUndefined();
    expect(requests[0].modId).toBe("todo:map");

    agent.resolveModBlit(requests[0].blitId, {});
    await expect(pending).resolves.toEqual({});
  });

  it("宿主答 deny 时把这句原样交回给 mod（画不上是正常结果）", async () => {
    const requests: ModRasterBlitRequest[] = [];
    const agent = await Agent.create({
      workdir,
      callbacks: { onModBlit: (payload) => requests.push(payload) },
    });
    activeAgent = agent;

    const pending = sink(agent)!(args);
    agent.resolveModBlit(requests[0].blitId, { deny: "画布换了尺寸" });
    await expect(pending).resolves.toEqual({ deny: "画布换了尺寸" });
  });

  it("宿主没接这条通道时立刻答 deny，不发请求", async () => {
    const agent = await Agent.create({ workdir });
    activeAgent = agent;

    await expect(sink(agent)!(args)).resolves.toEqual({
      deny: "这一端没有接上画布通道",
    });
  });

  it("超时按 deny 作答，晚到的回执不再改变结果", async () => {
    vi.useFakeTimers();
    const requests: ModRasterBlitRequest[] = [];
    const agent = await Agent.create({
      workdir,
      callbacks: { onModBlit: (payload) => requests.push(payload) },
    });
    activeAgent = agent;

    const pending = sink(agent)!(args);
    await vi.advanceTimersByTimeAsync(MOD_LIMITS.promptReadTimeoutMs);
    await expect(pending).resolves.toEqual({ deny: "画布没有回执" });

    // 界面在超时之后才把回执送回来：已经答过了，不能再翻案。
    agent.resolveModBlit(requests[0].blitId, {});
    await expect(pending).resolves.toEqual({ deny: "画布没有回执" });
  });

  it("宿主的回调自己抛错时答 deny，不让 mod 的 await 挂住", async () => {
    const agent = await Agent.create({
      workdir,
      callbacks: {
        onModBlit: () => {
          throw new Error("host blew up");
        },
      },
    });
    activeAgent = agent;

    await expect(sink(agent)!(args)).resolves.toEqual({
      deny: "这一端没有接住这一帧",
    });
  });
});
