import { render } from "../helpers/inkHarness.js";
import React, { createRef } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useInputManager } from "../../src/hooks/useInputManager.js";
import { HookTester, HookTesterRef } from "../helpers/HookTester.js";

type InputManagerState = ReturnType<typeof useInputManager>;

/**
 * `/focus [on|off]` 是**本地命令**（`AVAILABLE_COMMANDS` 登记、`useChat` 的
 * `toggleFocusView` 才是实现，spec ui/focus-view.md 场景 1）：输入状态机只负责
 * 把参数原样交出去 —— 不把这一行当成对话内容发给模型，也不自己猜 on/off。
 */
describe("useInputManager / `/focus`", () => {
  const onSendMessage = vi.fn();
  const onToggleFocusView = vi.fn();

  const setup = () => {
    const ref = createRef<HookTesterRef<unknown>>();
    render(
      <HookTester
        ref={ref}
        hook={() => useInputManager({ onSendMessage, onToggleFocusView })}
      />,
    );
    return () => ref.current?.getState() as InputManagerState;
  };

  beforeEach(() => {
    onSendMessage.mockClear();
    onToggleFocusView.mockClear();
  });

  it("带参数时把参数原样交出去，这一行不进模型", async () => {
    const getState = setup();
    await vi.waitFor(() => expect(getState()).toBeDefined());

    getState().handlePasteInput("/focus on");
    await getState().handleSubmit();

    await vi.waitFor(() =>
      expect(onToggleFocusView).toHaveBeenCalledWith("on"),
    );
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("从候选里选中裸命令时不带参数（取反由实现决定）", async () => {
    const getState = setup();
    await vi.waitFor(() => expect(getState()).toBeDefined());

    // 敲 "/focus" 会打开命令候选；Enter 选中的就是这条命令。
    getState().handlePasteInput("/focus");
    await vi.waitFor(() => {
      expect(getState().showCommandSelector).toBe(true);
    });
    getState().handleCommandSelect("focus");

    await vi.waitFor(() => expect(onToggleFocusView).toHaveBeenCalledTimes(1));
    // 没有参数就是「切换」——把 undefined 当 false 传下去会让裸命令永远只能关。
    expect(onToggleFocusView.mock.calls[0][0]).toBeUndefined();
    expect(onSendMessage).not.toHaveBeenCalled();
  });
});
