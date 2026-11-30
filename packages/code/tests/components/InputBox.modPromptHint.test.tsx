import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render as originalRender } from "../helpers/inkHarness.js";
import { InputBox } from "../../src/components/InputBox.js";
import { stripAnsiColors, MOD_PROMPT_HINT_DEBOUNCE_MS } from "wave-agent-sdk";

/**
 * 插件贴在输入框下方那一行的 `PromptHint`（spec ecosystem/plugin-mods.md
 * 「`PromptHint`：输入框那行提示」与「终端里这三样的落点」）：终端里它**紧跟
 * 权限模式提示、左对齐**，通知类（`$.ui.status`、登录提示、上下文百分比）留在
 * 右端。这个分工照 Claude Code —— 它那一行提示挂在模式指示之后，通知走的是另一套
 * `addNotification` 通道。
 */
let unmounts: Array<() => void> = [];
const render = (tree: React.ReactElement) => {
  const result = originalRender(tree);
  unmounts.push(result.unmount);
  return result;
};

afterEach(() => {
  unmounts.forEach((u) => u());
  unmounts = [];
  h.statuses.length = 0;
  h.renderModPromptHint.mockReset();
});

vi.mock("wave-agent-sdk", async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    PromptHistoryManager: {
      addEntry: vi.fn().mockResolvedValue(undefined),
      searchHistory: vi.fn().mockResolvedValue([]),
    },
  };
});

// `vi.mock` 的工厂会先于模块体求值，跨进工厂的东西必须走 `vi.hoisted`。
const h = vi.hoisted(() => ({
  renderModPromptHint: vi.fn<(props: unknown) => Promise<string>>(),
  statuses: [] as Array<{ plugin: string; text: string }>,
}));

vi.mock("../../src/contexts/useChat.js", () => ({
  useChat: () => ({
    permissionMode: "default",
    setPermissionMode: vi.fn(),
    setIsBtwActive: vi.fn(),
    backgroundTasks: [],
    messages: [],
    handleRewindSelect: vi.fn(),
    backgroundCurrentTask: vi.fn(),
    modFocusPaneId: null,
    modStatuses: h.statuses,
    modToasts: [],
    renderModPromptHint: h.renderModPromptHint,
  }),
}));

/** 含某段文字的那一行（去掉颜色码后）。 */
const rowWith = (frame: string | undefined, needle: string): string =>
  stripAnsiColors(frame ?? "")
    .split("\n")
    .find((line) => line.includes(needle)) ?? "";

// 等 mod 那一拍（宿主按 `MOD_PROMPT_HINT_DEBOUNCE_MS` 节流后才问）留出渲染余量。
const HINT_TIMEOUT = MOD_PROMPT_HINT_DEBOUNCE_MS * 10;

describe("InputBox 的 PromptHint 落点", () => {
  it("提示跟在权限模式提示后面、同一行", async () => {
    h.renderModPromptHint.mockResolvedValue("回车发送 · 草稿");
    const { lastFrame } = render(<InputBox />);

    await vi.waitFor(
      () => expect(rowWith(lastFrame(), "Mode:")).toContain("回车发送"),
      { timeout: HINT_TIMEOUT },
    );

    expect(rowWith(lastFrame(), "Mode:")).toContain(
      "Mode: default (Shift+Tab to cycle) · 回车发送 · 草稿",
    );
  });

  it("与 `$.ui.status` 同时在时：提示在左、status 在右，互不覆盖", async () => {
    h.renderModPromptHint.mockResolvedValue("回车发送");
    h.statuses.push({ plugin: "示例插件", text: "地图已就绪" });
    const { lastFrame } = render(<InputBox />);

    // status 是同步出现的，mod 那一拍要等节流过去 —— 等提示到位的才是最终那一帧。
    await vi.waitFor(
      () => expect(rowWith(lastFrame(), "Mode:")).toContain("回车发送"),
      { timeout: HINT_TIMEOUT },
    );

    const row = rowWith(lastFrame(), "Mode:");
    // 提示仍紧贴模式指示（status 没能把它挤到右端去），status 在它之后。
    expect(row).toContain("Mode: default (Shift+Tab to cycle) · 回车发送");
    expect(row).toContain("示例插件: 地图已就绪");
    expect(row.indexOf("回车发送")).toBeLessThan(
      row.indexOf("示例插件: 地图已就绪"),
    );
  });

  it("mod 改口返回空串后提示撤掉、模式提示还在", async () => {
    h.renderModPromptHint.mockResolvedValue("回车发送");
    const { stdin, lastFrame } = render(<InputBox />);

    await vi.waitFor(
      () => expect(rowWith(lastFrame(), "Mode:")).toContain("回车发送"),
      { timeout: HINT_TIMEOUT },
    );

    // 打一个字 = `isDraft` 变了 → 宿主再问一拍；这一拍 mod 什么都不给。
    h.renderModPromptHint.mockResolvedValue("");
    stdin.write("a");

    await vi.waitFor(
      () => expect(rowWith(lastFrame(), "Mode:")).not.toContain("回车发送"),
      { timeout: HINT_TIMEOUT },
    );
    expect(rowWith(lastFrame(), "Mode:")).toContain(
      "Mode: default (Shift+Tab to cycle)",
    );
  });
});
