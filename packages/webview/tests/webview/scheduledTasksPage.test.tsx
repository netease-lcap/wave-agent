import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, screen, act, within } from "@testing-library/react";
import React from "react";
import {
  ScheduledTasksPage,
  scheduledTasksBadgeOf,
} from "../../src/components/ScheduledTasksPage";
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

/** 页面显示的本机钟点（断言里算一遍，避免写死 UTC 偏移）。 */
function localStamp(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    " " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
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
  /** 宿主推一份整快照（任务 + 运行记录 + 主机名表 + 文件不可用的现场）。 */
  const push = (
    tasks: ScheduledTaskView[],
    runs: ScheduledTaskRunView[] = [],
    hosts: ScheduledTaskHostOption[] = HOSTS,
    unavailable?: { path: string; error: string },
    maxRunsPerTask?: number,
  ) => {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            command: "desktopScheduledTasks",
            tasks,
            runs,
            hosts,
            unavailable,
            maxRunsPerTask,
          },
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

  it("列表行带下次运行时间；没有下一次的态不编时间", () => {
    const page = renderPage();
    const nextRunAt = "2026-12-04T01:07:00.000Z";
    page.push([
      task({ id: "a", nextRunAt }),
      // 暂停：没有下一次（宿主把 nextRunAt 清掉），状态徽标已经说了「已暂停」。
      task({ id: "b", enabled: false, status: "paused" }),
    ]);

    // 规格故事「创建并看到一条定时任务」场景 1：列表要能看见下次什么时候跑。
    expect(screen.getByTestId("scheduled-task-next-a")).toHaveTextContent(
      "下次 " + localStamp(nextRunAt),
    );
    expect(screen.queryByTestId("scheduled-task-next-b")).toBeNull();
  });

  it("建 worktree 失败与指令失败分得开：分类 + 原因全文 + 重试", () => {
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
          skipReason: "worktree_failed",
          error: "新建 worktree 失败：基线分支不存在",
        },
        {
          id: "r2",
          taskId: "a",
          trigger: "schedule",
          startedAt: "2026-12-02T01:07:00.000Z",
          status: "failed",
          sessionId: "s2",
          error: "起会话后这一轮报错：模型返回 400",
        },
      ],
    );
    fireEvent.click(screen.getByTestId("scheduled-task-a"));

    // 分类文案：建树失败不是「跳过」那种笼统说法，也不是「失败」。
    expect(
      within(screen.getByTestId("scheduled-run-r1")).getByText(
        "没能建出 worktree",
      ),
    ).toBeInTheDocument();
    // 指令失败那一行：状态徽标与那一行小字都是「失败」（全文在下面那块）。
    expect(
      within(screen.getByTestId("scheduled-run-r2")).getByText("失败", {
        selector: ".scheduled-run-note",
      }),
    ).toBeInTheDocument();

    // 原因全文单独一块（行内那行小字是省略号，详情里要看得全）。
    expect(screen.getByTestId("scheduled-run-error-r1")).toHaveTextContent(
      "新建 worktree 失败：基线分支不存在",
    );
    expect(screen.getByTestId("scheduled-run-error-r2")).toHaveTextContent(
      "起会话后这一轮报错：模型返回 400",
    );

    // 建树失败那次根本没有会话，那一行点不开：补救入口是「立即运行」。
    expect(screen.getByTestId("scheduled-run-r1")).toBeDisabled();
    fireEvent.click(screen.getByTestId("scheduled-run-retry-r1"));
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksRunNow",
      id: "a",
    });
  });

  it("目录不是 git 仓库：藏掉 worktree 那一行、说明原因，提交也不带这个开关", async () => {
    const page = renderPage();
    page.push([task({ id: "a" })]);
    fireEvent.click(screen.getByTestId("scheduled-tasks-new"));

    // 目录一有值就去问宿主「这是不是 git 仓库」——问的是**任务**那台主机。
    await vi.waitFor(() => {
      expect(page.sent()).toContainEqual({
        command: "desktopListGitBranches",
        workdir: "C:/work/demo",
        host: "local",
      });
    });
    expect(
      screen.getByTestId("scheduled-task-form-worktree"),
    ).toBeInTheDocument();

    // 宿主回 null = 不是仓库（与分屏选择器同一条探测）。
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            command: "desktopGitBranches",
            workdir: "C:/work/demo",
            host: "local",
            result: null,
          },
        }),
      );
    });

    // 整行不出现（不是置灰）：这个目录根本没有分支可切。
    expect(screen.queryByTestId("scheduled-task-form-worktree")).toBeNull();
    expect(screen.getByTestId("scheduled-task-form-not-git")).toHaveTextContent(
      "这个目录不是 git 仓库，会在原目录里直接跑。",
    );

    fireEvent.change(screen.getByTestId("scheduled-task-form-name"), {
      target: { value: "每日冒烟" },
    });
    fireEvent.change(screen.getByTestId("scheduled-task-form-prompt"), {
      target: { value: "跑一下冒烟" },
    });
    fireEvent.click(screen.getByTestId("scheduled-task-form-submit"));
    // 界面上选不了的开关不能被偷偷发出去。
    expect(
      page.sent().find((m) => m.command === "desktopScheduledTasksCreate")
        ?.input,
    ).toMatchObject({ useWorktree: false, sourceBranch: undefined });
  });

  it("任务文件读不出来：显式报错 + 路径 + 重新读取，不当成没有任务", () => {
    const page = renderPage();
    const path = "C:/Users/me/AppData/wave-desktop/scheduled-tasks.json";
    page.push([], [], HOSTS, {
      path,
      error: "文件内容不是一份任务表（版本或结构认不出来）",
    });

    expect(screen.getByTestId("scheduled-tasks-unavailable")).toHaveTextContent(
      path,
    );
    // 两种空态必须分开：同一句「还没有定时任务」会让人以为任务被删了。
    expect(screen.queryByTestId("scheduled-tasks-empty")).toBeNull();
    // 这时候建了也落不了盘（宿主不会覆盖那个文件），入口关掉。
    expect(screen.getByTestId("scheduled-tasks-new")).toBeDisabled();

    fireEvent.click(screen.getByTestId("scheduled-tasks-reload"));
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksReload",
    });

    // 修好之后宿主推一份正常快照：报错消失、任务回到列表。
    page.push([task({ id: "a" })]);
    expect(screen.queryByTestId("scheduled-tasks-unavailable")).toBeNull();
    expect(screen.getByTestId("scheduled-task-a")).toBeInTheDocument();
  });

  it("位置不能用了：行上摘掉主机、只留原因，详情给一条横幅且不禁用运行", () => {
    const page = renderPage();
    page.push(
      [
        task({
          id: "gone",
          host: "ssh-deleted-conn",
          nextRunAt: "2026-12-17T01:07:00.000Z",
        }),
      ],
      [],
      [
        { id: "local", label: "本机" },
        {
          id: "ssh-deleted-conn",
          label: "abc（连接已删除）",
          missing: "connection",
        },
      ],
    );

    const row = screen.getByTestId("scheduled-task-gone");
    // 主机段整段摘掉：不写「不可用」、也不把内部 id 甩给用户。
    expect(row.textContent).not.toContain("ssh-deleted-conn");
    // 原因只说一遍（行尾状态词），meta 段里不再重复第二遍。
    expect(row.textContent?.split("连接已删除")).toHaveLength(2);
    // 位置没了，排着的时间点没有意义。
    expect(screen.queryByTestId("scheduled-task-next-gone")).toBeNull();
    expect(screen.getByTestId("scheduled-task-status-gone").textContent).toBe(
      "连接已删除",
    );

    fireEvent.click(row);
    // 原因只在横幅里说一遍：详情的位置段就只剩目录本身（host 标签里那句
    // 「（连接已删除）」不再跟着一起出现）。
    expect(
      screen.getByTestId("scheduled-tasks-detail").textContent,
    ).not.toContain("（连接已删除）");
    // 一条横幅说原因 + 一个改绑动作。
    expect(
      screen.getByTestId("scheduled-task-host-wait").textContent,
    ).toContain("连接已删除");
    expect(
      screen.getByTestId("scheduled-task-host-wait-edit"),
    ).toBeInTheDocument();
    // 位置问题不禁用「立即运行」：点下去宿主记一条跳过，用户看得见结果。
    const runNow = screen.getByTestId(
      "scheduled-task-run-now",
    ) as HTMLButtonElement;
    expect(runNow.disabled).toBe(false);
    fireEvent.click(runNow);
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksRunNow",
      id: "gone",
    });
  });

  it("WSL 发行版不可用：原因写「发行版」那一档，不误报成连接被删", () => {
    const page = renderPage();
    page.push(
      [task({ id: "w", host: "wsl:Gone" })],
      [],
      [
        { id: "local", label: "本机" },
        { id: "wsl:Gone", label: "Gone (WSL)", missing: "distro" },
      ],
    );

    expect(screen.getByTestId("scheduled-task-status-w").textContent).toBe(
      "WSL 发行版不可用",
    );
  });

  it("已经跑完的一次性任务：主机没了也不挂横幅，行上照样写「已跑完」", () => {
    const page = renderPage();
    page.push(
      [
        task({
          id: "once",
          host: "ssh-deleted-conn",
          schedule: { fireAt: "2026-12-01T01:00:00.000Z" },
          scheduleText: "只跑一次 · 2026-12-01 09:00",
          lastRunAt: "2026-12-01T01:00:30.000Z",
          status: "completed",
        }),
      ],
      [],
      [
        { id: "local", label: "本机" },
        {
          id: "ssh-deleted-conn",
          label: "abc（连接已删除）",
          missing: "connection",
        },
      ],
    );

    // 它本来就没有下一个时间点，横幅那句「改绑之后照常触发」对它是假的；
    // 把「已跑完」换成主机侧的原因也是把有用的信息弄丢了。
    expect(screen.getByTestId("scheduled-task-status-once").textContent).toBe(
      "已跑完",
    );
    fireEvent.click(screen.getByTestId("scheduled-task-once"));
    expect(screen.queryByTestId("scheduled-task-host-wait")).toBeNull();
    // 位置照样写着（带原因后缀），信息不丢。
    expect(screen.getByTestId("scheduled-tasks-detail").textContent).toContain(
      "（连接已删除）",
    );
  });

  it("复制成新任务：表单预填同一份内容，名字加「副本」且重名往后加序号", () => {
    const page = renderPage();
    page.push([
      task({ id: "a", name: "依赖检查" }),
      task({ id: "b", name: "依赖检查 副本" }),
    ]);
    fireEvent.click(screen.getByTestId("scheduled-task-a"));
    fireEvent.click(screen.getByTestId("scheduled-task-copy"));

    expect(
      (screen.getByTestId("scheduled-task-form-name") as HTMLInputElement)
        .value,
    ).toBe("依赖检查 副本 2");
    expect(
      (screen.getByTestId("scheduled-task-form-prompt") as HTMLTextAreaElement)
        .value,
    ).toBe("跑一下冒烟");

    // 走「新建」而不是「更新」——复制不覆盖原任务。
    fireEvent.click(screen.getByTestId("scheduled-task-form-submit"));
    expect(page.sent()).toContainEqual(
      expect.objectContaining({ command: "desktopScheduledTasksCreate" }),
    );
  });

  it("删除先确认：说明运行记录会删、会话只脱钩，不确认就不发命令", () => {
    const page = renderPage();
    page.push(
      [task({ id: "a" })],
      [
        {
          id: "r1",
          taskId: "a",
          trigger: "schedule",
          startedAt: "2026-12-03T01:07:00.000Z",
          status: "succeeded",
          sessionId: "s1",
        },
        {
          id: "r2",
          taskId: "a",
          trigger: "schedule",
          startedAt: "2026-12-02T01:07:00.000Z",
          status: "failed",
          sessionId: "s2",
        },
      ],
    );
    fireEvent.click(screen.getByTestId("scheduled-task-a"));
    fireEvent.click(screen.getByTestId("scheduled-task-delete"));

    expect(page.sent()).not.toContainEqual(
      expect.objectContaining({ command: "desktopScheduledTasksDelete" }),
    );
    const dialog = screen.getByTestId("confirm-dialog-overlay");
    expect(dialog.textContent).toContain("2 条运行记录会一起删掉");
    expect(dialog.textContent).toContain("2 个会话不会被删掉");

    fireEvent.click(screen.getByTestId("confirm-dialog-confirm"));
    expect(page.sent()).toContainEqual({
      command: "desktopScheduledTasksDelete",
      id: "a",
    });
  });

  it("删除确认的两条退路都不发删除命令：点取消、按 Esc", () => {
    const page = renderPage();
    page.push([task({ id: "a" })]);
    fireEvent.click(screen.getByTestId("scheduled-task-a"));

    // 点取消：对话框关掉，什么都没发。
    fireEvent.click(screen.getByTestId("scheduled-task-delete"));
    fireEvent.click(screen.getByTestId("confirm-dialog-cancel"));
    expect(screen.queryByTestId("confirm-dialog-overlay")).toBeNull();

    // 按 Esc：同上。
    fireEvent.click(screen.getByTestId("scheduled-task-delete"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("confirm-dialog-overlay")).toBeNull();

    expect(page.sent()).not.toContainEqual(
      expect.objectContaining({ command: "desktopScheduledTasksDelete" }),
    );
  });

  it("运行历史标题旁说明保留上限，数字取宿主下发的那份", () => {
    const page = renderPage();
    page.push([task({ id: "a" })], [], HOSTS, undefined, 20);
    fireEvent.click(screen.getByTestId("scheduled-task-a"));
    expect(
      screen.getByTestId("scheduled-tasks-history-limit").textContent,
    ).toContain("最近 20 条");
  });
});

describe("侧栏徽标推导", () => {
  const run = (
    taskId: string,
    status: ScheduledTaskRunView["status"],
  ): ScheduledTaskRunView => ({
    id: "run-" + taskId + "-" + status,
    taskId,
    trigger: "schedule",
    startedAt: "2026-12-03T01:07:00.000Z",
    status,
  });

  it("等你处理压过在跑，在跑压过上次失败；最近一次不是失败就不报", () => {
    expect(
      scheduledTasksBadgeOf(
        [
          task({ id: "a", status: "needsInput" }),
          task({ id: "b", status: "running" }),
        ],
        [run("a", "running")],
      ),
    ).toBe("needsInput");
    expect(
      scheduledTasksBadgeOf([task({ id: "b", status: "running" })], []),
    ).toBe("running");
    // 运行记录由宿主头插：第一条就是最近一次。
    expect(
      scheduledTasksBadgeOf(
        [task({ id: "c", status: "active" })],
        [run("c", "failed"), run("c", "succeeded")],
      ),
    ).toBe("failed");
    expect(
      scheduledTasksBadgeOf(
        [task({ id: "c", status: "active" })],
        [run("c", "succeeded"), run("c", "failed")],
      ),
    ).toBeNull();
    expect(scheduledTasksBadgeOf([], [])).toBeNull();
  });
});
