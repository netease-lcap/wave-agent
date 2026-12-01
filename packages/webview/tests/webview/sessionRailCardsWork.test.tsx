import { describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, within } from "./test-utils";
import { ProgressCard } from "../../src/components/sessionRailCards/ProgressCard";
import { BackgroundTasksCard } from "../../src/components/sessionRailCards/BackgroundTasksCard";
import type { BackgroundTaskSummary } from "../../src/types";

/**
 * 对话信息栏的两张纯展示卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 这里钉三件事：正常数据下摘要与每行文本落在哪、空数组时整卡返回 null（卡片壳的
 * 注释明确要求调用方别发空壳 —— `Children.toArray` 丢掉 null，整列才会跟着消失）、
 * 超出行数上限时只报数量。任务卡另外钉「运行中的行有圆点」与「给了 onOpen 才有打开
 * 箭头的入口」。
 *
 * 字段一律照真实的 `BackgroundTaskSummary` 写（id/type/status/startTime 必填，描述
 * 与命令行各是可选字段），这样接线时不用再对字段名。
 */

const tasks: BackgroundTaskSummary[] = [
  {
    id: "t1",
    type: "shell",
    status: "running",
    startTime: 0,
    command: "pnpm -F wave-webview test",
  },
  {
    id: "t2",
    type: "subagent",
    status: "completed",
    startTime: 0,
    description: "梳理卡片壳的接口",
  },
  {
    id: "t3",
    type: "workflow",
    status: "failed",
    startTime: 0,
    description: "批量改文档",
  },
];

describe("对话信息栏 · 进度卡", () => {
  it("正常渲染：摘要给已完成/总数，每行一条待办并按状态标出字形", () => {
    render(
      <ProgressCard
        todos={[
          { content: "读完卡片壳", status: "completed" },
          { content: "写进度卡", status: "completed" },
          { content: "跑单测", status: "completed" },
          { content: "接线到对话信息栏", status: "in_progress" },
          { content: "补文档截图", status: "pending" },
        ]}
      />,
    );

    const card = screen.getByTestId("session-rail-card-progress");
    expect(within(card).getByText("进度")).toBeTruthy();
    expect(within(card).getByText("3/5")).toBeTruthy();

    const rows = within(card).getAllByTestId("session-rail-progress-row");
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual([
      "completed",
      "completed",
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(within(rows[0]).getByText("✓")).toBeTruthy();
    expect(within(rows[3]).getByText("●")).toBeTruthy();
    expect(within(rows[4]).getByText("○")).toBeTruthy();
    expect(within(rows[3]).getByText("接线到对话信息栏")).toBeTruthy();
    expect(within(rows[4]).getByText("补文档截图")).toBeTruthy();

    expect(rows[0].className).toContain("session-rail-progress-row--completed");
    expect(rows[3].className).toContain(
      "session-rail-progress-row--in_progress",
    );
    expect(rows[4].className).toContain("session-rail-progress-row--pending");
    expect(within(card).queryByTestId("session-rail-progress-more")).toBeNull();
  });

  it("待办为空时返回 null，整卡不占位", () => {
    const { container } = render(<ProgressCard todos={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("默认最多 6 行，多出来的报「还有 N 项」", () => {
    const todos = Array.from({ length: 8 }, (_, index) => ({
      content: `第 ${index + 1} 条待办`,
      status: index < 2 ? ("completed" as const) : ("pending" as const),
    }));
    render(<ProgressCard todos={todos} />);

    const card = screen.getByTestId("session-rail-card-progress");
    expect(within(card).getByText("2/8")).toBeTruthy();
    expect(
      within(card).getAllByTestId("session-rail-progress-row"),
    ).toHaveLength(6);
    expect(within(card).getByText("第 6 条待办")).toBeTruthy();
    expect(within(card).queryByText("第 7 条待办")).toBeNull();
    expect(
      within(card).getByTestId("session-rail-progress-more").textContent,
    ).toBe("还有 2 项");
  });

  it("给了 maxRows 就按它截断", () => {
    const todos = Array.from({ length: 5 }, (_, index) => ({
      content: `第 ${index + 1} 条待办`,
      status: "pending" as const,
    }));
    render(<ProgressCard todos={todos} maxRows={2} />);

    const card = screen.getByTestId("session-rail-card-progress");
    expect(
      within(card).getAllByTestId("session-rail-progress-row"),
    ).toHaveLength(2);
    expect(
      within(card).getByTestId("session-rail-progress-more").textContent,
    ).toBe("还有 3 项");
  });
});

describe("对话信息栏 · 后台任务卡", () => {
  it("正常渲染：摘要给运行中数量，每行描述 + 状态字，行首没有状态标记", () => {
    render(<BackgroundTasksCard tasks={tasks} />);

    const card = screen.getByTestId("session-rail-card-backgroundTasks");
    expect(within(card).getByText("后台任务")).toBeTruthy();
    expect(within(card).getByText("1 个运行中")).toBeTruthy();

    const rows = within(card).getAllByTestId(
      "session-rail-background-task-row",
    );
    expect(rows).toHaveLength(3);
    // shell 任务没有 description，退回它的 command。
    expect(within(rows[0]).getByText("pnpm -F wave-webview test")).toBeTruthy();
    expect(within(rows[1]).getByText("梳理卡片壳的接口")).toBeTruthy();
    expect(within(rows[0]).getByText("运行中")).toBeTruthy();
    expect(within(rows[1]).getByText("已完成")).toBeTruthy();
    expect(within(rows[2]).getByText("失败")).toBeTruthy();

    // 行首不放状态标记（圆点只在运行中行有，就会把任务名整体推右 12px，同一张卡
    // 里对不齐）：每一行的第一个子元素都是任务名本身。
    for (const row of rows) {
      expect(row.firstElementChild?.className).toBe("session-rail-row-primary");
    }
  });

  it("任务为空时返回 null，整卡不占位", () => {
    const { container } = render(<BackgroundTasksCard tasks={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("默认最多 4 行，多出来的报「还有 N 个」", () => {
    const many: BackgroundTaskSummary[] = Array.from(
      { length: 6 },
      (_, index) => ({
        id: `t${index + 1}`,
        type: "shell",
        status: index === 0 ? "running" : "completed",
        startTime: 0,
        command: `sleep ${index + 1}`,
      }),
    );
    render(<BackgroundTasksCard tasks={many} />);

    const card = screen.getByTestId("session-rail-card-backgroundTasks");
    expect(within(card).getByText("1 个运行中")).toBeTruthy();
    expect(
      within(card).getAllByTestId("session-rail-background-task-row"),
    ).toHaveLength(4);
    expect(within(card).getByText("sleep 4")).toBeTruthy();
    expect(within(card).queryByText("sleep 5")).toBeNull();
    expect(
      within(card).getByTestId("session-rail-background-task-more").textContent,
    ).toBe("还有 2 个");
  });

  it("运行中的行有「停止」，点击走 onStop，stoppingId 命中的那条转圈并禁用", () => {
    const onStop = vi.fn();
    const { unmount } = render(
      <BackgroundTasksCard tasks={tasks} onStop={onStop} stoppingId={null} />,
    );

    const rows = screen.getAllByTestId("session-rail-background-task-row");
    // 只有运行中那条有得停：已完成 / 失败的行右侧只有状态字。
    const stop = within(rows[0]).getByTestId(
      "session-rail-background-task-stop",
    );
    expect(stop.getAttribute("aria-label")).toBe("停止任务");
    expect(
      within(rows[1]).queryByTestId("session-rail-background-task-stop"),
    ).toBeNull();
    expect(
      within(rows[2]).queryByTestId("session-rail-background-task-stop"),
    ).toBeNull();

    // 状态字与行右缘之间是**定宽槽**：停不了的行也占同一个槽，右端才不会一
    // 行一个位置（对齐由构造保证，不看按钮文案多宽）。
    for (const row of rows) {
      expect(row.querySelector(".session-rail-task-slot")).not.toBeNull();
    }

    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledWith("t1");

    unmount();

    // 命令已发出、回执未到：图标换转圈并禁用（spec 场景 54）。
    render(
      <BackgroundTasksCard tasks={tasks} onStop={onStop} stoppingId="t1" />,
    );
    const stopping = screen.getByTestId("session-rail-background-task-stop");
    expect(stopping.getAttribute("data-stopping")).toBe("true");
    expect(stopping.getAttribute("aria-label")).toBe("正在停止任务");
    expect(
      within(stopping).getByTestId("session-rail-background-task-stop-spinner"),
    ).not.toBeNull();
    expect(stopping.hasAttribute("disabled")).toBe(true);
  });

  it("不给 onStop 就不渲染停止按钮（纯摘要视图）", () => {
    render(<BackgroundTasksCard tasks={tasks} />);
    expect(
      screen.queryByTestId("session-rail-background-task-stop"),
    ).toBeNull();
  });

  it("给了 onOpen 才有打开箭头，点击走回调", () => {
    const onOpen = vi.fn();
    const { unmount } = render(
      <BackgroundTasksCard tasks={tasks} onOpen={onOpen} />,
    );

    fireEvent.click(screen.getByLabelText("打开后台任务"));
    expect(onOpen).toHaveBeenCalledTimes(1);

    unmount();
    render(<BackgroundTasksCard tasks={tasks} />);
    expect(screen.queryByLabelText("打开后台任务")).toBeNull();
  });
});
