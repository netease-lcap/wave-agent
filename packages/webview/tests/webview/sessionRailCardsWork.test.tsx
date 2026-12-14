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
 * 超出行数上限时只报数量。任务卡另外钉三件事：卡内只列进行中的行（已结束的折成
 * 卡底那行汇总）、点一行就进那条任务的详情、卡头没有打开面板的箭头。
 *
 * 字段一律照真实的 `BackgroundTaskSummary` 写（id/type/status/startTime 必填，描述
 * 与命令行各是可选字段），这样接线时不用再对字段名。
 */

/** 三档类型各一条的**进行中**任务：行内图标、停止、点行、折行都用它（场景 85）。 */
const runningTasks: BackgroundTaskSummary[] = [
  {
    id: "r1",
    type: "shell",
    status: "running",
    startTime: 0,
    command: "pnpm -F wave-webview test",
  },
  {
    id: "r2",
    type: "subagent",
    status: "running",
    startTime: 0,
    description: "梳理卡片壳的接口",
  },
  {
    id: "r3",
    type: "workflow",
    status: "running",
    startTime: 0,
    description: "批量改文档",
  },
];

/** 已结束的三态：卡内不占行，折成卡底那一行（场景 85）。 */
const finishedTasks: BackgroundTaskSummary[] = [
  {
    id: "f1",
    type: "shell",
    status: "completed",
    startTime: 0,
    command: "pnpm build",
  },
  {
    id: "f2",
    type: "subagent",
    status: "failed",
    startTime: 0,
    description: "跑一次端到端",
  },
  {
    id: "f3",
    type: "workflow",
    status: "killed",
    startTime: 0,
    description: "批量改文档",
  },
];

const tasks: BackgroundTaskSummary[] = [...runningTasks, ...finishedTasks];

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
  });

  it("待办为空时返回 null，整卡不占位", () => {
    const { container } = render(<ProgressCard todos={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("待办再多也全部列出，不折行", () => {
    // 参考 Claude Code 桌面端：进度卡是把 steps 全列，没有条数上限，
    // 也就没有「还有 N 项」这类折叠出口。
    const todos = Array.from({ length: 8 }, (_, index) => ({
      content: `第 ${index + 1} 条待办`,
      status: index < 2 ? ("completed" as const) : ("pending" as const),
    }));
    render(<ProgressCard todos={todos} />);

    const card = screen.getByTestId("session-rail-card-progress");
    expect(within(card).getByText("2/8")).toBeTruthy();
    expect(
      within(card).getAllByTestId("session-rail-progress-row"),
    ).toHaveLength(8);
    expect(within(card).getByText("第 8 条待办")).toBeTruthy();
    expect(within(card).queryByTestId("session-rail-progress-more")).toBeNull();
  });
});

describe("对话信息栏 · 后台任务卡", () => {
  it("正常渲染：卡头给运行中数量，卡内只列进行中的行，行首只有类型图标", () => {
    render(<BackgroundTasksCard tasks={tasks} />);

    const card = screen.getByTestId("session-rail-card-backgroundTasks");
    expect(within(card).getByText("后台任务")).toBeTruthy();
    expect(within(card).getByText("3 个运行中")).toBeTruthy();

    const rows = within(card).getAllByTestId(
      "session-rail-background-task-row",
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual([
      "running",
      "running",
      "running",
    ]);
    expect(within(rows[0]).getByText("pnpm -F wave-webview test")).toBeTruthy();
    expect(within(rows[1]).getByText("梳理卡片壳的接口")).toBeTruthy();
    expect(within(rows[0]).getByText("运行中")).toBeTruthy();

    // 已结束的三态不逐条占行（场景 85）：它们的任务名与命令行都不在卡内。
    expect(within(card).queryByText("pnpm build")).toBeNull();
    expect(within(card).queryByText("跑一次端到端")).toBeNull();

    // 行首只有类型图标、没有状态标记：圆点那种「只有部分行才有的行首标记」会
    // 把任务名整体推右；图标是每行都有的固定列，不参与这件事（规格场景 83）。
    for (const row of rows) {
      const first = row.firstElementChild!;
      expect(first.tagName).toBe("I");
      expect(first.getAttribute("class")).toContain("codicon");
    }
  });

  it("已结束的折成卡底一行：条数 + 失败数，点它打开面板列表", () => {
    const onOpenFinished = vi.fn();
    render(
      <BackgroundTasksCard tasks={tasks} onOpenFinished={onOpenFinished} />,
    );

    const finished = screen.getByTestId("session-rail-finished-tasks");
    expect(finished.tagName).toBe("BUTTON");
    expect(finished).toHaveTextContent("3 个已完成");
    expect(finished).toHaveTextContent("1 个失败");
    // 集合图标不是三档类型图标里的任何一颗（场景 85）。
    expect(finished.querySelector("i.codicon")!.className).toContain(
      "codicon-history",
    );

    fireEvent.click(finished);
    expect(onOpenFinished).toHaveBeenCalledTimes(1);
  });

  it("没有失败就不写失败数；不给回调时那行只读、不可点", () => {
    const clean: BackgroundTaskSummary[] = runningTasks.concat([
      {
        id: "c1",
        type: "shell",
        status: "completed",
        startTime: 0,
        command: "sleep 1",
      },
    ]);
    render(<BackgroundTasksCard tasks={clean} />);

    const finished = screen.getByTestId("session-rail-finished-tasks");
    expect(finished.tagName).toBe("DIV");
    expect(finished).toHaveTextContent("1 个已完成");
    expect(finished.textContent).not.toContain("失败");
  });

  it("一条进行中的都没有时：卡头不写数量，正文只剩那行汇总", () => {
    render(<BackgroundTasksCard tasks={finishedTasks} />);

    const card = screen.getByTestId("session-rail-card-backgroundTasks");
    expect(
      within(card).queryAllByTestId("session-rail-background-task-row"),
    ).toHaveLength(0);
    expect(card.querySelector(".session-rail-card-summary")).toBeNull();
    expect(
      within(card).getByTestId("session-rail-finished-tasks"),
    ).toHaveTextContent("3 个已完成");
  });

  it("任务为空时返回 null，整卡不占位", () => {
    const { container } = render(<BackgroundTasksCard tasks={[]} />);
    expect(container.innerHTML).toBe("");
  });
  it("默认最多 4 行，多出来的报「还有 N 个」，点一次全展开再点收起", () => {
    const many: BackgroundTaskSummary[] = Array.from(
      { length: 6 },
      (_, index) => ({
        id: "m" + (index + 1),
        type: "shell",
        status: "running",
        startTime: 0,
        command: "sleep " + (index + 1),
      }),
    );
    render(<BackgroundTasksCard tasks={many} />);

    const card = screen.getByTestId("session-rail-card-backgroundTasks");
    expect(within(card).getByText("6 个运行中")).toBeTruthy();
    expect(
      within(card).getAllByTestId("session-rail-background-task-row"),
    ).toHaveLength(4);
    expect(within(card).getByText("sleep 4")).toBeTruthy();
    expect(within(card).queryByText("sleep 5")).toBeNull();

    // 折起来的任务得有出路：那一行是按钮，点一次全展开、再点收起。
    const more = within(card).getByTestId("session-rail-background-task-more");
    expect(more.textContent).toBe("还有 2 个");
    expect(more.tagName).toBe("BUTTON");
    fireEvent.click(more);
    expect(
      within(card).getAllByTestId("session-rail-background-task-row"),
    ).toHaveLength(6);
    expect(within(card).getByText("sleep 6")).toBeTruthy();
    expect(more).toHaveTextContent("收起");
    fireEvent.click(more);
    expect(
      within(card).getAllByTestId("session-rail-background-task-row"),
    ).toHaveLength(4);
    expect(within(card).queryByText("sleep 5")).toBeNull();

    // 折行只数进行中的：这批全是进行中，所以没有卡底汇总行（场景 84/85）。
    expect(
      within(card).queryByTestId("session-rail-finished-tasks"),
    ).toBeNull();
  });

  it("运行中的行有「停止」，点击走 onStop，stoppingId 命中的那条转圈并禁用", () => {
    const onStop = vi.fn();
    const { unmount } = render(
      <BackgroundTasksCard tasks={tasks} onStop={onStop} stoppingId={null} />,
    );

    const rows = screen.getAllByTestId("session-rail-background-task-row");
    const stop = within(rows[0]).getByTestId(
      "session-rail-background-task-stop",
    );
    expect(stop.getAttribute("aria-label")).toBe("停止任务");

    // 状态字与行右缘之间是**定宽槽**：每行都占同一个槽，右端才不会一行一个位置
    // （对齐由构造保证，不看按钮文案多宽）。
    for (const row of rows) {
      expect(row.querySelector(".session-rail-task-slot")).not.toBeNull();
    }

    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledWith("r1");

    unmount();

    // 命令已发出、回执未到：图标换转圈并禁用（spec 场景 58）。
    render(
      <BackgroundTasksCard tasks={tasks} onStop={onStop} stoppingId="r1" />,
    );
    const stopping = screen.getAllByTestId(
      "session-rail-background-task-stop",
    )[0];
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

  it("点一行就进那条任务的详情（整行热区，回车等价），卡头没有「打开面板」", () => {
    const onOpenTask = vi.fn();
    render(
      <BackgroundTasksCard
        tasks={tasks}
        onOpenTask={onOpenTask}
        onStop={vi.fn()}
      />,
    );

    // 整行是热区（规格场景 79）：落到行内文字上也算，带的是这一条的 id。
    const row = screen.getAllByTestId("session-rail-background-task-row")[1];
    expect(row.getAttribute("role")).toBe("button");
    expect(row.getAttribute("tabindex")).toBe("0");
    fireEvent.click(within(row).getByText("梳理卡片壳的接口"));
    expect(onOpenTask).toHaveBeenCalledWith("r2");

    onOpenTask.mockClear();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(onOpenTask).toHaveBeenCalledWith("r2");

    // 行尾那颗「停止」有自己的行为，不能顺带把面板也开了（规格场景 80）。
    onOpenTask.mockClear();
    fireEvent.click(
      screen.getAllByTestId("session-rail-background-task-stop")[0],
    );
    expect(onOpenTask).not.toHaveBeenCalled();

    // 卡头只有标题与折叠开关（规格场景 81）：没有「打开面板」这类入口。
    expect(screen.queryByRole("button", { name: "打开后台任务" })).toBeNull();
  });

  it("每行行首一颗类型图标：shell / 子代理 / 工作流各一档，且只表类型", () => {
    render(<BackgroundTasksCard tasks={tasks} />);

    const rows = screen.getAllByTestId("session-rail-background-task-row");
    const iconOf = (row: HTMLElement) => row.querySelector("i.codicon");

    // 三档一一对应（规格场景 83）：terminal / robot / type-hierarchy-sub。
    expect(iconOf(rows[0])!.className).toContain("codicon-terminal");
    expect(iconOf(rows[1])!.className).toContain("codicon-robot");
    expect(iconOf(rows[2])!.className).toContain("codicon-type-hierarchy-sub");

    // 排在任务名之前（行内容的第一项），且对读屏隐藏：行的无障碍名已经带了这些信息。
    expect(rows[0].firstElementChild).toBe(iconOf(rows[0]));
    expect(iconOf(rows[0])!.getAttribute("aria-hidden")).toBe("true");
    expect(iconOf(rows[1])!.className).toBe(
      "codicon codicon-robot session-rail-task-kind-icon",
    );
  });

  it("折成「还有 N 个」的那一行不带类型图标（场景 84）", () => {
    const many: BackgroundTaskSummary[] = Array.from(
      { length: 5 },
      (_, index) => ({
        id: "x" + (index + 1),
        type: "shell",
        status: "running",
        startTime: 0,
        command: "sleep " + (index + 1),
      }),
    );
    render(<BackgroundTasksCard tasks={many} maxRows={3} />);

    const expander = screen.getByRole("button", { name: "还有 2 个" });
    expect(expander.querySelector(".codicon")).toBeNull();
  });
});
