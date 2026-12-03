import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, screen, act, within } from "@testing-library/react";
import React from "react";
import { ScheduledTasksPage } from "../../src/components/ScheduledTasksPage";
import type {
  ScheduledTaskHostOption,
  ScheduledTaskRunView,
  ScheduledTaskView,
} from "../../src/components/ScheduledTasksPage";

/**
 * 定时任务整页（spec automation/scheduled-tasks.md）。
 *
 * 页面的数据全是宿主推来的：一份 desktopScheduledTasks 快照里同时带任务、运行
 * 记录与主机名表，页面自己不算状态（启用 / 时间表 / 最近一次运行都是宿主推导
 * 好的）。所以用例直接注入快照、锚定 testid，动作断言也只看到 postMessage 出去
 * 的那条 command —— 真正的主机行为在 packages/desktop/tests/scheduledTasks.test.ts。
 *
 * 只覆盖「页面自己那一层」：主机筛选、新建后自动选中、跳过/失败的文案还原、
 * 表单本地校验（不通过不关表单）、动作发对命令。
 */

function task(
  overrides: Partial<ScheduledTaskView> & { id: string },
): ScheduledTaskView {
  const { id, ...rest } = overrides;
  return {
    id,
    name: "任务 " + id,
    prompt: "跑一下冒烟",
    host: "local",
    workdir: "C:/work/demo",
    schedule: { cron: "7 9 * * *" },
    enabled: true,
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    status: "active",
    scheduleText: "每天 09:07",
    ...rest,
  };
}

const HOSTS: ScheduledTaskHostOption[] = [
  { id: "local", label: "本机" },
  { id: "wsl:Ubuntu-24.04", label: "Ubuntu-24.04 (WSL)" },
];

function renderPage() {
  const vscode = { postMessage: vi.fn() };
  const onBack = vi.fn();
  const view = render(
    <ScheduledTasksPage
      onBack={onBack}
      vscode={vscode as never}
      defaultHost="local"
      defaultWorkdir="C:/work/demo"
    />,
  );
  const sent = () =>
    vscode.postMessage.mock.calls.map(
      ([message]) => message as Record<string, unknown>,
    );
  /** 宿主推一份整快照（任务 + 运行记录 + 主机名表）。 */
  const push = (
    tasks: ScheduledTaskView[],
    runs: ScheduledTaskRunView[] = [],
    hosts: ScheduledTaskHostOption[] = HOSTS,
  ) => {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { command: "desktopScheduledTasks", tasks, runs, hosts },
        }),
      );
    });
  };
  return { view, vscode, onBack, sent, push };
}

describe("定时任务整页", () => {
  it("列表按主机筛选：点某台主机只剩它的任务，点「全部」回来", () => {
    const page = renderPage();
    // 页面刚打开先要一份快照（之后的更新都是宿主推的）。
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksList",
    });
    page.push([
      task({ id: "a" }),
      task({ id: "b", host: "wsl:Ubuntu-24.04", scheduleText: "每天 18:00" }),
    ]);

    expect(screen.getByTestId("scheduled-task-a")).toBeInTheDocument();
    expect(screen.getByTestId("scheduled-task-b")).toBeInTheDocument();

    fireEvent.click(
      screen.getByTestId("scheduled-tasks-filter-wsl:Ubuntu-24.04"),
    );
    expect(screen.queryByTestId("scheduled-task-a")).toBeNull();
    expect(screen.getByTestId("scheduled-task-b")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("scheduled-tasks-filter-all"));
    expect(screen.getByTestId("scheduled-task-a")).toBeInTheDocument();
    expect(screen.getByTestId("scheduled-task-b")).toBeInTheDocument();
  });

  it("首次快照不选中任何一条，新建出现的那条自动选中", () => {
    const page = renderPage();
    page.push([task({ id: "a" })]);
    expect(screen.queryByTestId("scheduled-task-run-now")).toBeNull();

    // 宿主存完新建任务会再推一份快照：多出来的那条要自动选中，否则用户存完
    // 详情区还是空的，「立即运行」「编辑」得再点一下列表才看得见。
    page.push([task({ id: "a" }), task({ id: "b", name: "新加的那条" })]);
    expect(
      within(screen.getByTestId("scheduled-tasks-detail")).getByText(
        "新加的那条",
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId("scheduled-task-run-now")).toBeInTheDocument();
  });

  it("跳过照实写原因、失败照实写错误、等你处理给提示", () => {
    const page = renderPage();
    page.push(
      [task({ id: "a" })],
      [
        {
          id: "r1",
          taskId: "a",
          trigger: "schedule",
          startedAt: "2026-12-03T01:07:00.000Z",
          status: "skipped",
          skipReason: "host_unavailable",
          error: "连不上这台主机：Connection refused",
        },
        {
          id: "r2",
          taskId: "a",
          trigger: "schedule",
          startedAt: "2026-12-02T01:07:00.000Z",
          status: "succeeded",
          sessionId: "s1",
          needsInput: true,
        },
        {
          id: "r3",
          taskId: "a",
          trigger: "manual",
          startedAt: "2026-12-01T01:07:00.000Z",
          status: "succeeded",
          sessionId: "s2",
          branch: "worktree-abc",
        },
      ],
    );
    fireEvent.click(screen.getByTestId("scheduled-task-a"));

    // 跳过原因只是分类，用户要看的是具体那一句，两者一起显示。
    expect(
      within(screen.getByTestId("scheduled-run-r1")).getByText(
        "主机连不上 · 连不上这台主机：Connection refused",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("这次运行在等你处理权限或问题"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("scheduled-run-r3")).getByText(
        "worktree worktree-abc",
      ),
    ).toBeInTheDocument();
  });

  it("表单本地能挡的错当场报，且表单留着不关", () => {
    const page = renderPage();
    page.push([task({ id: "a" })]);
    fireEvent.click(screen.getByTestId("scheduled-tasks-new"));

    fireEvent.click(screen.getByTestId("scheduled-task-form-submit"));
    expect(screen.getByTestId("scheduled-task-form-error")).toHaveTextContent(
      "给这条任务起个名字。",
    );
    expect(screen.getByTestId("scheduled-task-form")).toBeInTheDocument();
    expect(
      page.sent().some((m) => m.command === "desktopScheduledTasksCreate"),
    ).toBe(false);

    fireEvent.change(screen.getByTestId("scheduled-task-form-name"), {
      target: { value: "每日冒烟" },
    });
    fireEvent.change(screen.getByTestId("scheduled-task-form-prompt"), {
      target: { value: "跑一下冒烟" },
    });
    fireEvent.change(screen.getByTestId("scheduled-task-form-cron"), {
      target: { value: "7 9 * *" },
    });
    fireEvent.click(screen.getByTestId("scheduled-task-form-submit"));
    expect(screen.getByTestId("scheduled-task-form-error")).toHaveTextContent(
      "时间表要 5 段：分 时 日 月 周。",
    );

    fireEvent.change(screen.getByTestId("scheduled-task-form-cron"), {
      target: { value: "7 9 * * *" },
    });
    fireEvent.click(screen.getByTestId("scheduled-task-form-submit"));
    expect(screen.queryByTestId("scheduled-task-form")).toBeNull();
    // 默认工作位置来自当前会话（目录 + 主机），表单不用用户再填一遍。
    expect(
      page.sent().find((m) => m.command === "desktopScheduledTasksCreate")
        ?.input,
    ).toMatchObject({
      name: "每日冒烟",
      prompt: "跑一下冒烟",
      host: "local",
      workdir: "C:/work/demo",
      cron: "7 9 * * *",
      useWorktree: false,
    });
  });

  it("立即运行 / 暂停发对命令", () => {
    const page = renderPage();
    page.push([task({ id: "a" })]);
    fireEvent.click(screen.getByTestId("scheduled-task-a"));

    fireEvent.click(screen.getByTestId("scheduled-task-run-now"));
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksRunNow",
      id: "a",
    });

    // 已启用的那条上面那颗是「暂停」，点下去发的是 enabled: false。
    expect(screen.getByTestId("scheduled-task-toggle")).toHaveTextContent(
      "暂停",
    );
    fireEvent.click(screen.getByTestId("scheduled-task-toggle"));
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksSetEnabled",
      id: "a",
      enabled: false,
    });
  });

  it("点运行历史切到那次运行的会话，并把整页收起来", () => {
    const page = renderPage();
    page.push(
      [task({ id: "a" })],
      [
        {
          id: "r1",
          taskId: "a",
          trigger: "manual",
          startedAt: "2026-12-03T01:07:00.000Z",
          status: "succeeded",
          sessionId: "s1",
        },
      ],
    );
    fireEvent.click(screen.getByTestId("scheduled-task-a"));
    fireEvent.click(screen.getByTestId("scheduled-run-r1"));

    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksOpenRun",
      host: "local",
      sessionId: "s1",
    });
    // 整页盖在 pane 行上面：不收起的话宿主把会话切到背后，用户看不见。
    expect(page.onBack).toHaveBeenCalledTimes(1);
  });
});
