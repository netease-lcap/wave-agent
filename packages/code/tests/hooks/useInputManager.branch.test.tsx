import { render } from "../helpers/inkHarness.js";
import React, { createRef } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useInputManager } from "../../src/hooks/useInputManager.js";
import { HookTester, HookTesterRef } from "../helpers/HookTester.js";

type InputManagerState = ReturnType<typeof useInputManager>;

// `/branch` 是本地命令（spec commands/branch-command.md「命令登记」）：它不进
// `onSendMessage`，参数原样交给 `onBranchSession`。
describe("useInputManager /branch command", () => {
  const onBranchSession = vi.fn();

  const setup = (
    onSendMessage?: NonNullable<
      Parameters<typeof useInputManager>[0]
    >["onSendMessage"],
  ) => {
    const ref = createRef<HookTesterRef<unknown>>();
    render(
      <HookTester
        ref={ref}
        hook={() =>
          useInputManager({
            onBranchSession,
            onSendMessage,
            onHasSlashCommand: () => false,
          })
        }
      />,
    );
    const getState = () => ref.current?.getState() as InputManagerState;
    return { getState };
  };

  beforeEach(() => {
    onBranchSession.mockClear();
  });

  it("passes the given name through for /branch <name>", async () => {
    const { getState } = setup();
    await vi.waitFor(() => {
      expect(getState()).toBeDefined();
    });

    getState().handlePasteInput("/branch 实验 A");
    await getState().handleSubmit();

    await vi.waitFor(() => {
      expect(onBranchSession).toHaveBeenCalledWith("实验 A");
    });
  });

  it("calls onBranchSession with undefined for a bare /branch picked from the selector", async () => {
    const { getState } = setup();
    await vi.waitFor(() => {
      expect(getState()).toBeDefined();
    });

    // Typing "/branch" opens the command selector; Enter selects the command.
    getState().handlePasteInput("/branch");
    await vi.waitFor(() => {
      expect(getState().showCommandSelector).toBe(true);
    });
    getState().handleCommandSelect("branch");

    await vi.waitFor(() => {
      expect(onBranchSession).toHaveBeenCalledWith(undefined);
    });
  });

  it("never sends /branch to the model", async () => {
    const onSendMessage = vi.fn();
    const { getState } = setup(onSendMessage);
    await vi.waitFor(() => {
      expect(getState()).toBeDefined();
    });

    getState().handlePasteInput("/branch 实验 A");
    await getState().handleSubmit();

    await vi.waitFor(() => {
      expect(onBranchSession).toHaveBeenCalled();
    });
    expect(onSendMessage).not.toHaveBeenCalled();
  });
});
