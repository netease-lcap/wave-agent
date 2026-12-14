/**
 * 侧栏「定时任务」入口的徽标（spec docs/specs/automation/scheduled-tasks.md）。
 *
 * 徽标不是页面自己画的：整页是桌面端的一个 pane，侧栏在它外面，所以宿主推来的
 * 那份 desktopScheduledTasks 快照要在 ChatApp 里缩成三档状态（运行中 / 等你处理 /
 * 上次失败），再往下传给侧栏。这里跑真 DesktopApp，只核三件事：
 * 挑状态、画出来、以及打开整页后让位（页面里已经有同样的信息）。
 */

import { describe, it, expect, afterEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { sendCommand } from "./test-utils";
import {
  renderDesktopApp,
  resetHostTier,
  resetPanelState,
} from "./desktopHarness";
import type {
  ScheduledTaskHostOption,
  ScheduledTaskRunView,
  ScheduledTaskView,
} from "../../src/components/ScheduledTasksPage";

const WORKDIR = "/Users/dev/projects/wave-agent";

const HOSTS: ScheduledTaskHostOption[] = [{ id: "local", label: "本机" }];

function task(
  overrides: Partial<ScheduledTaskView> & { id: string },
): ScheduledTaskView {
  const { id, ...rest } = overrides;
  return {
    id,
    name: "任务 " + id,
    prompt: "跑一下冒烟",
    host: "local",
    workdir: WORKDIR,
    schedule: { cron: "7 9 * * *" },
    enabled: true,
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    status: "active",
    scheduleText: "每天 09:07",
    ...rest,
  };
}

function run(
  overrides: Partial<ScheduledTaskRunView> & { id: string; taskId: string },
): ScheduledTaskRunView {
  const { id, taskId, ...rest } = overrides;
  return {
    id,
    taskId,
    startedAt: "2026-12-03T01:07:00.000Z",
    trigger: "schedule",
    status: "succeeded",
    ...rest,
  };
}

/** 挂上桌面端一个分屏，再推一份定时任务快照（徽标只认这份）。 */
function boot(tasks: ScheduledTaskView[], runs: ScheduledTaskRunView[] = []) {
  const result = renderDesktopApp();
  sendCommand("desktopWorkdirState", {
    workdir: WORKDIR,
    recentWorkdirs: [WORKDIR],
  });
  sendCommand("setInitialState", {
    messages: [],
    isStreaming: false,
    sessions: [],
    isAuthenticated: true,
    permissionMode: "default",
  });
  sendCommand("desktopScheduledTasks", {
    tasks,
    runs,
    hosts: HOSTS,
    maxRunsPerTask: 50,
  });
  return result;
}

/** 任何一档徽标（三档的 testid 前缀相同）。 */
const anyBadge = () => screen.queryByTestId(/^desktop-scheduled-tasks-badge-/);

afterEach(() => {
  resetHostTier();
  resetPanelState();
});

describe("侧栏定时任务徽标", () => {
  it("有任务等你处理：入口挂琥珀点，且读屏能听到", async () => {
    boot(
      [task({ id: "a", status: "needsInput" })],
      [run({ id: "r1", taskId: "a" })],
    );

    await screen.findByTestId("desktop-scheduled-tasks-badge-needsInput");
    expect(
      screen.queryByTestId("desktop-scheduled-tasks-badge-running"),
    ).toBeNull();
    // 点本身是 aria-hidden 的装饰，信息要靠按钮的无障碍名传出去。
    expect(screen.getByTestId("desktop-scheduled-tasks")).toHaveAttribute(
      "aria-label",
      "定时任务（有任务等你处理）",
    );
  });

  it("运行中优先于失败，等你处理又优先于运行中", async () => {
    // 一条在跑 + 一条上次失败 → 报「运行中」（失败那档只在没有更急的事时出）。
    boot(
      [task({ id: "a", status: "running" }), task({ id: "b" })],
      [run({ id: "r1", taskId: "b", status: "failed" })],
    );
    await screen.findByTestId("desktop-scheduled-tasks-badge-running");
    expect(
      screen.queryByTestId("desktop-scheduled-tasks-badge-failed"),
    ).toBeNull();

    // 再来一条等确认的 → 变成「等你处理」。
    sendCommand("desktopScheduledTasks", {
      tasks: [
        task({ id: "a", status: "running" }),
        task({ id: "b" }),
        task({ id: "c", status: "needsInput" }),
      ],
      runs: [run({ id: "r1", taskId: "b", status: "failed" })],
      hosts: HOSTS,
      maxRunsPerTask: 50,
    });
    await screen.findByTestId("desktop-scheduled-tasks-badge-needsInput");
    expect(
      screen.queryByTestId("desktop-scheduled-tasks-badge-running"),
    ).toBeNull();
  });

  it("上次失败挂失败档；后来都正常了，徽标跟着消失", async () => {
    // 先让失败档真的出来一次（正控）——直接断言「没有徽标」的用例改坏了也照样绿。
    boot(
      [task({ id: "a" })],
      [run({ id: "r1", taskId: "a", status: "failed" })],
    );
    await screen.findByTestId("desktop-scheduled-tasks-badge-failed");
    expect(screen.getByTestId("desktop-scheduled-tasks")).toHaveAttribute(
      "aria-label",
      "定时任务（上次运行失败）",
    );

    // 之后跑成功一次 → 三档都不该再挂，无障碍名回到素名。
    sendCommand("desktopScheduledTasks", {
      tasks: [task({ id: "a" })],
      runs: [run({ id: "r2", taskId: "a", status: "succeeded" })],
      hosts: HOSTS,
      maxRunsPerTask: 50,
    });
    await waitFor(() => expect(anyBadge()).toBeNull());
    expect(screen.getByTestId("desktop-scheduled-tasks")).toHaveAttribute(
      "aria-label",
      "定时任务",
    );
  });

  it("建不出 worktree 的「跳过」也算上次失败；位置不可用的跳过不算", async () => {
    boot(
      [task({ id: "a" })],
      [
        run({
          id: "r1",
          taskId: "a",
          status: "skipped",
          skipReason: "worktree_failed",
        }),
      ],
    );
    await screen.findByTestId("desktop-scheduled-tasks-badge-failed");

    // 换一条只是「这台主机连不上」的跳过：任务本身没出问题，不该报失败。
    sendCommand("desktopScheduledTasks", {
      tasks: [task({ id: "a" })],
      runs: [
        run({
          id: "r2",
          taskId: "a",
          status: "skipped",
          skipReason: "host_unavailable",
        }),
      ],
      hosts: HOSTS,
      maxRunsPerTask: 50,
    });
    await waitFor(() => expect(anyBadge()).toBeNull());
  });

  it("打开整页后徽标让位（页面上已有同一份信息）", async () => {
    boot([task({ id: "a", status: "needsInput" })]);
    await screen.findByTestId("desktop-scheduled-tasks-badge-needsInput");

    fireEvent.click(screen.getByTestId("desktop-scheduled-tasks"));

    await waitFor(() => expect(anyBadge()).toBeNull());
    expect(screen.getByTestId("desktop-scheduled-tasks")).toHaveAttribute(
      "aria-label",
      "定时任务",
    );
  });
});
