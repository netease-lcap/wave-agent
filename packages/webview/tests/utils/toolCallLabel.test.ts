import { describe, expect, it } from "vitest";
import {
  AGENT_TOOL_NAME,
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  REPL_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { ToolBlock } from "../../src/types";
import {
  executedToolDescription,
  executedToolHead,
} from "../../src/utils/toolCallLabel";

/**
 * 「这次调用给的那段人话描述」这一个判据本身（spec ui/focus-view.md 场景 3）。
 *
 * 两个渲染点（聚焦视图折叠卡卡头、工具行卡头）都只问它，所以判据里每一维都要
 * 在这里钉住：哪几个 stage 算、判空三种、空白归一、参数不是 JSON。渲染层的
 * 组合（谁显示工具名）在 `focusItems.test.ts` 与 e2e 里各自守。
 */
const blockAt = (
  stage: ToolBlock["stage"],
  parameters?: unknown,
  name: string = BASH_TOOL_NAME,
): Pick<ToolBlock, "stage" | "parameters" | "name"> =>
  ({
    stage,
    parameters,
    name,
  }) as Pick<ToolBlock, "stage" | "parameters" | "name">;

const args = (extra: Record<string, unknown>) =>
  JSON.stringify({ command: "pnpm test", ...extra });

describe("executedToolDescription", () => {
  it("已经进入执行阶段（running / end）才返回，两档逐字相同", () => {
    // 2026-12-08 定案：口径从「只 running」顺延到 end，于是同一次调用
    // running → end 时卡头文案不变（这正是要消掉的那次跳变）。
    const running = executedToolDescription(
      blockAt("running", args({ description: "跑折叠卡相关的 e2e" })),
    );
    const ended = executedToolDescription(
      blockAt("end", args({ description: "跑折叠卡相关的 e2e" })),
    );
    expect(running).toBe("跑折叠卡相关的 e2e");
    expect(ended).toBe(running);
  });

  it("start / streaming 一律当没有（参数还在流，卡头留在兜底那句）", () => {
    for (const stage of ["start", "streaming"] as const) {
      expect(
        executedToolDescription(
          blockAt(stage, args({ description: "跑折叠卡相关的 e2e" })),
        ),
      ).toBeUndefined();
    }
  });

  it("判空三种全算没有：空串、纯空白、非字符串", () => {
    for (const description of ["", "  \n\t ", 42, null, ["跑测试"]]) {
      expect(
        executedToolDescription(blockAt("running", args({ description }))),
      ).toBeUndefined();
    }
  });

  it("没给参数、或参数不是 JSON，都当没有", () => {
    expect(
      executedToolDescription(blockAt("running", undefined)),
    ).toBeUndefined();
    // bash 模式的 `! 命令`：整串就是命令本身，没有 JSON 可言。
    expect(
      executedToolDescription(blockAt("running", "ls -la")),
    ).toBeUndefined();
    expect(executedToolDescription(blockAt("end", "null"))).toBeUndefined();
  });

  it("多行 / 连续空白压成一行再返回", () => {
    expect(
      executedToolDescription(
        blockAt("end", args({ description: "第一段\n\n第二段   第三段" })),
      ),
    ).toBe("第一段 第二段 第三段");
  });
});

describe("工具名让位的适用范围（DESCRIPTION_AS_HEAD_TOOLS）", () => {
  // 判据是白名单，不是「参数里有没有 description 这个键」：第三方工具的那个字段
  // 装的是它自己 schema 里的东西（常常是工单 / 评论正文），工具名才是它唯一稳定
  // 的身份。所以两个方向都要钉住 —— 集内的六个认，集外一律不认。
  const describedAt = (name: string) =>
    executedToolDescription(
      blockAt("running", args({ description: "跑一下" }), name),
    );

  it("允许集里六个工具各自都认自己的 description", () => {
    for (const name of [
      BASH_TOOL_NAME,
      POWERSHELL_TOOL_NAME,
      REPL_TOOL_NAME,
      AGENT_TOOL_NAME,
      TASK_CREATE_TOOL_NAME,
      TASK_UPDATE_TOOL_NAME,
    ]) {
      expect(describedAt(name)).toBe("跑一下");
    }
  });

  it("集外的工具一律不认：MCP、插件，以及没声明 description 的内置工具", () => {
    for (const name of [
      "mcp__github__create_issue",
      "mcp__x__y",
      "acme-review_ticket",
      "Read",
      "Write",
      "kb_search",
    ]) {
      expect(describedAt(name)).toBeUndefined();
    }
  });

  it("块上没有工具名（老转录）也当没有", () => {
    expect(describedAt("")).toBeUndefined();
  });
});

describe("executedToolHead", () => {
  const head = (
    name: string,
    parameters: unknown,
    compactParams: string | undefined,
    stage: ToolBlock["stage"] = "end",
  ) => executedToolHead({ name, stage, parameters, compactParams } as never);

  it("允许集内：摘要有就用摘要，摘要为空才用归一后的 description", () => {
    expect(
      head(BASH_TOOL_NAME, args({ description: "跑一下" }), "pnpm test"),
    ).toBe("pnpm test");
    // 任务管理那两个动作没有 formatter（compactParams 恒为空串）。
    for (const name of [TASK_CREATE_TOOL_NAME, TASK_UPDATE_TOOL_NAME]) {
      expect(
        head(
          name,
          JSON.stringify({ description: "第一段\n\n第二段   第三段" }),
          "",
        ),
      ).toBe("第一段 第二段 第三段");
    }
  });

  it("集外工具没有 head：调用点走「工具名 + 摘要」，description 完全不参与", () => {
    expect(
      head(
        "mcp__github__create_issue",
        args({ description: "登录接口 500 的工单正文" }),
        "",
      ),
    ).toBeUndefined();
  });

  it("允许集里但这次没给 description：老样子（返回 undefined）", () => {
    expect(head(BASH_TOOL_NAME, args({}), "pnpm test")).toBeUndefined();
  });
});
