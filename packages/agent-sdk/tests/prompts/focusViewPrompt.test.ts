import { describe, it, expect } from "vitest";
import {
  buildSystemPrompt,
  buildSystemPromptSections,
  FOCUS_VIEW_PROMPT,
} from "../../src/prompts/index.js";

/**
 * 聚焦视图那一段系统提示词（spec `ui/focus-view-cli.md`）：工具描述说的是「这次
 * 调用是干什么的」，这一段说的是「这一轮什么时候算说完」—— 两者缺一，模型就会把
 * 结论留在自己的正文里，而那正是这个视图看不见的地方。
 */
describe("focus view prompt section", () => {
  it("appends the section as the last one when the view is on", () => {
    const sections = buildSystemPromptSections(undefined, [], {
      workdir: "/test/workdir",
      focusView: true,
    });

    const last = sections[sections.length - 1];
    expect(last.id).toBe("focus-view");
    expect(last.text).toBe(FOCUS_VIEW_PROMPT);
    // session 档：它只对这一场会话成立，别落进可缓存的 shared 前缀。
    expect(last.scope).toBe("session");
    expect(sections.filter((s) => s.id === "focus-view")).toHaveLength(1);
  });

  it("leaves the prompt untouched when the view is off", () => {
    for (const focusView of [undefined, false]) {
      const sections = buildSystemPromptSections(undefined, [], {
        workdir: "/test/workdir",
        focusView,
      });
      expect(sections.some((s) => s.id === "focus-view")).toBe(false);
      expect(sections.some((s) => s.text.includes("SendUserMessage"))).toBe(
        false,
      );
    }
  });

  it("reaches the request as the tail of the non-cacheable block", () => {
    const blocks = buildSystemPrompt(undefined, [], {
      workdir: "/test/workdir",
      focusView: true,
    });

    const session = blocks.find((block) => block.cacheable === false);
    expect(session?.text).toContain("# Focus view");
    expect(session?.text.endsWith(FOCUS_VIEW_PROMPT)).toBe(true);
    // 可缓存前缀里不能出现它：否则开关一翻就整段缓存失效。
    const shared = blocks.find((block) => block.cacheable === true);
    expect(shared?.text).not.toContain("# Focus view");
  });

  it("states the contract the runtime relies on", () => {
    // 与 AI 侧的兜底提醒同一条口径：一轮一次、交结论而不是过程。
    expect(FOCUS_VIEW_PROMPT).toContain("SendUserMessage");
    expect(FOCUS_VIEW_PROMPT).toContain("not shown to them");
    expect(FOCUS_VIEW_PROMPT).toContain("Send it once, at the end");
    expect(FOCUS_VIEW_PROMPT).toContain("Not a recap of the work");
  });

  it("coexists with the lean prompt set", () => {
    const sections = buildSystemPromptSections(undefined, [], {
      workdir: "/test/workdir",
      leanPrompt: true,
      focusView: true,
    });
    expect(sections.some((s) => s.id === "harness")).toBe(true);
    expect(sections[sections.length - 1].id).toBe("focus-view");
  });
});
