import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import React from "react";
import { DesktopApp } from "../../src/components/DesktopApp";
import { createMockVscode, fireInput, sendHostMessage } from "./test-utils";
import { sessionUi } from "../../src/utils/sessionUiStore";
import { fixtures } from "wave-webview-fixtures";

/**
 * 输入框那行提示（spec `ecosystem/plugin-mods.md`「`PromptHint`：输入框那行
 * 提示」）的落点。
 *
 * 这一层钉三件事：回包真的画出来（一行纯文本、整行替换、空串收回）、归属键是
 * `requestId`（草稿态来回时晚到的那笔即弃）、以及拉取只在草稿态/忙碌态**变了**的
 * 时候发（每次输入的状态都一样，不该重复问 mod —— 节流/去抖在上游）。
 */

function renderDesktop() {
  window.waveHostType = "desktop";
  const vscode = createMockVscode();
  const view = render(<DesktopApp vscode={vscode} />);
  sendHostMessage(fixtures.desktopWorkdirState({ workdir: "/work/a" }));
  sendHostMessage(fixtures.authStatusResponse());
  return { vscode, unmount: view.unmount };
}

const input = () => screen.getByTestId("message-input");

/** webview→host 的提示拉取请求。 */
const hintRequests = (vscode: ReturnType<typeof createMockVscode>) =>
  vscode.postMessage.mock.calls
    .map(([msg]) => msg as Record<string, unknown>)
    .filter((m) => m.command === "modPromptHintRender");

/** 打出草稿：宿主靠 `innerText` 读内容，所以先写文本再派发 input。 */
async function typeDraft(text: string) {
  const element = input();
  element.focus();
  element.textContent = text;
  await fireInput(element, { inputType: "insertText" });
}

/** 等在途的那笔拉取落地（回包才能用它的 `requestId` 配对上）。 */
async function waitForRequest(
  vscode: ReturnType<typeof createMockVscode>,
  count: number,
) {
  await vi.waitFor(() => expect(hintRequests(vscode)).toHaveLength(count));
  return hintRequests(vscode)[count - 1];
}

afterEach(() => {
  delete window.waveHostType;
  vi.useRealTimers();
  sessionUi.prune(new Set());
});

describe("desktop mod PromptHint（输入框那行提示）", () => {
  it("回包把提示画出来，整行替换、带全文 title（场景 1）", async () => {
    const { vscode } = renderDesktop();
    expect(screen.queryByTestId("mod-prompt-hint")).toBeNull();

    const request = await waitForRequest(vscode, 1);
    // 空草稿、不在跑：拉取就是这两个布尔。
    expect(request.payload).toMatchObject({ isDraft: false, isWorking: false });

    sendHostMessage(
      fixtures.desktopModPromptHint("先说清楚要改哪个文件", {
        requestId: String(request.requestId),
      }),
    );
    expect(screen.getByTestId("mod-prompt-hint")).toHaveTextContent(
      "先说清楚要改哪个文件",
    );
    expect(screen.getByTestId("mod-prompt-hint").getAttribute("title")).toBe(
      "先说清楚要改哪个文件",
    );

    // 下一帧整份替换（不是追加）。
    sendHostMessage(
      fixtures.desktopModPromptHint("换个说法", {
        requestId: String(request.requestId),
      }),
    );
    expect(screen.getByTestId("mod-prompt-hint")).toHaveTextContent("换个说法");
  });

  it("空串把那一行收回，不留空位（场景 2）", async () => {
    const { vscode } = renderDesktop();
    const request = await waitForRequest(vscode, 1);

    sendHostMessage(
      fixtures.desktopModPromptHint("提示", {
        requestId: String(request.requestId),
      }),
    );
    expect(screen.getByTestId("mod-prompt-hint")).toBeTruthy();

    sendHostMessage(
      fixtures.desktopModPromptHint("", {
        requestId: String(request.requestId),
      }),
    );
    expect(screen.queryByTestId("mod-prompt-hint")).toBeNull();
  });

  it("草稿一变就再问一次，晚到的旧回包不画回去（场景 3）", async () => {
    const { vscode } = renderDesktop();
    const first = await waitForRequest(vscode, 1);

    await typeDraft("我打了一半");
    const second = await waitForRequest(vscode, 2);
    expect(second.payload).toMatchObject({ isDraft: true, isWorking: false });

    // 最新的那笔回包照画。
    sendHostMessage(
      fixtures.desktopModPromptHint("草稿可以发了", {
        requestId: String(second.requestId),
      }),
    );
    expect(screen.getByTestId("mod-prompt-hint")).toHaveTextContent(
      "草稿可以发了",
    );

    // 早先那笔迟到的回包：请求已经过期，画回去等于把提示停在旧状态上。
    sendHostMessage(
      fixtures.desktopModPromptHint("空草稿时的提示", {
        requestId: String(first.requestId),
      }),
    );
    expect(screen.getByTestId("mod-prompt-hint")).toHaveTextContent(
      "草稿可以发了",
    );
  });

  it("提示落在输入卡上沿、状态行下面，不在输入框底栏（场景 4）", async () => {
    const { vscode } = renderDesktop();
    const request = await waitForRequest(vscode, 1);

    sendHostMessage(
      fixtures.desktopModStatus({
        sessionId: "s1",
        modId: "todo:a",
        plugin: "示例插件",
        text: "地图已就绪",
      }),
    );
    sendHostMessage(
      fixtures.desktopModPromptHint("先说清楚要改哪个文件", {
        requestId: String(request.requestId),
      }),
    );

    const hint = screen.getByTestId("mod-prompt-hint");
    const status = screen.getByTestId("mod-status");

    // 不在输入卡里（改之前它挤在卡底栏、用量环左侧）。
    expect(hint.closest(".input-wrapper")).toBeNull();
    // 跟状态行同一个栈、紧挨着排在它后面：状态在上、提示在下。
    expect(hint.previousElementSibling).toBe(status);
    expect(
      status.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });
});
