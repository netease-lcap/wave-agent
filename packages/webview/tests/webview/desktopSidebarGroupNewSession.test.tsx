/**
 * 侧栏分组标题行尾的「新建对话」（spec `docs/specs/desktop/desktop-sessions.md`
 * 「侧栏分组标题上直接新建对话」）。
 *
 * 这条入口的产品语义是「在**这个目录**开一段新对话」——不必先点开该目录下的某条
 * 旧对话，也不必再走目录选择。宿主侧它等价于在目录选择器里选中该目录
 * （`desktopSelectRecentWorkdir`：起新会话 + 把该目录记成「最近打开」第一项），
 * 所以本套件断言的就是那条既有通路，不另造命令。
 */

import { describe, it, expect, afterEach } from "vitest";
import { userEvent } from "vitest/browser";
import { screen } from "@testing-library/react";
import { sendCommand } from "./test-utils";
import {
  renderDesktopApp,
  resetHostTier,
  resetPanelState,
  sentCommands,
} from "./desktopHarness";

const DIR_A = "/Users/dev/projects/wave-agent";
const DIR_B = "/Users/dev/projects/shop-server";
const DIR_GONE = "/Users/dev/projects/removed-repo";

const treeSession = (
  sessionId: string,
  title: string,
  folderMissing = false,
) => ({
  sessionId,
  title,
  lastActiveAt: Date.now(),
  hasWorktree: false,
  running: false,
  waitingConfirmation: false,
  ...(folderMissing ? { folderMissing: true } : {}),
});

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

const newEntryId = (host: string, workdir: string) =>
  `desktop-session-group-new-${host}:${workdir}`;

const newEntry = (host: string, workdir: string) =>
  screen.getByTestId(newEntryId(host, workdir));

afterEach(() => {
  resetHostTier();
  resetPanelState();
});

describe("Sidebar group header → new conversation in that directory", () => {
  it("starts the session in the group's own host + directory", async () => {
    const { vscode } = renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: DIR_A,
      recentWorkdirs: [DIR_A, DIR_B],
    });
    sendCommand("desktopSessionTree", {
      groups: [
        {
          host: "local",
          workdir: DIR_A,
          sessions: [treeSession("s1", "会话一")],
        },
        {
          // 远端主机分组（spec 场景 6）：按钮必须把 host 一起带出去，否则新
          // 会话会落到本机同名目录上。
          host: "wsl:Ubuntu-24.04",
          hostLabel: "Ubuntu-24.04 (WSL)",
          workdir: DIR_B,
          sessions: [treeSession("s2", "会话二")],
        },
      ],
    });
    sendCommand("setInitialState", initialState);

    await expect
      .poll(() => screen.queryAllByTestId(/desktop-session-group-new-/).length)
      .toBe(2);

    const logBefore = sentCommands(vscode).length;
    await userEvent.click(newEntry("local", DIR_A));
    await expect
      .poll(() =>
        sentCommands(vscode)
          .slice(logBefore)
          .filter(
            (message) => message.command === "desktopSelectRecentWorkdir",
          ),
      )
      .toContainEqual(
        expect.objectContaining({
          command: "desktopSelectRecentWorkdir",
          path: DIR_A,
          host: "local",
        }),
      );

    await userEvent.click(newEntry("wsl:Ubuntu-24.04", DIR_B));
    await expect
      .poll(() =>
        sentCommands(vscode)
          .slice(logBefore)
          .filter(
            (message) => message.command === "desktopSelectRecentWorkdir",
          ),
      )
      .toContainEqual(
        expect.objectContaining({
          command: "desktopSelectRecentWorkdir",
          path: DIR_B,
          host: "wsl:Ubuntu-24.04",
        }),
      );
  });

  it("流式生成中仍可点，键盘 Enter 与点击同义", async () => {
    const { vscode } = renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: DIR_A,
      recentWorkdirs: [DIR_A],
    });
    sendCommand("desktopSessionTree", {
      groups: [
        {
          host: "local",
          workdir: DIR_A,
          sessions: [{ ...treeSession("s1", "会话一"), running: true }],
        },
      ],
    });
    // 场景 10：多会话并行，侧栏里有会话在流式生成也不得禁用这颗按钮。
    sendCommand("setInitialState", initialState);
    sendCommand("startStreaming");

    // 门在下面那条命令断言上：流式生成中点/回车仍要发出新建命令（按钮没有被
    // 禁用这件事由「命令确实发出去了」证明，不需要另写一条恒真的断言）。
    const entry = newEntry("local", DIR_A);
    entry.focus();
    const logBefore = sentCommands(vscode).length;
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(() =>
        sentCommands(vscode)
          .slice(logBefore)
          .filter(
            (message) => message.command === "desktopSelectRecentWorkdir",
          ),
      )
      .toContainEqual(
        expect.objectContaining({
          command: "desktopSelectRecentWorkdir",
          path: DIR_A,
          host: "local",
        }),
      );
  });

  it("hides the entry for a group whose directory is gone", async () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: DIR_A,
      recentWorkdirs: [DIR_A, DIR_GONE],
    });
    sendCommand("desktopSessionTree", {
      groups: [
        {
          host: "local",
          workdir: DIR_A,
          sessions: [treeSession("s1", "会话一")],
        },
        {
          // spec 场景 5：分组目录已被宿主探测为不存在 ⇒ 入口不成立，不渲染。
          // 判据取宿主下发的**组级** folderMissing（按 group.workdir 探），所以这里
          // 故意让组内会话自身都正常：会话级的 flag 管的是「这条会话进得去吗」，
          // 与本按钮无关。
          host: "local",
          workdir: DIR_GONE,
          folderMissing: true,
          sessions: [treeSession("s2", "会话二")],
        },
      ],
    });
    sendCommand("setInitialState", initialState);

    await expect
      .poll(() => screen.queryAllByTestId(/desktop-session-group-new-/).length)
      .toBe(1);
    expect(screen.queryByTestId(newEntryId("local", DIR_GONE))).toBeNull();
    // 分组本身照旧（会话行仍能点进去换文件夹继续）。
    expect(
      screen.queryByTestId(`desktop-session-group-local:${DIR_GONE}`),
    ).not.toBeNull();
  });

  it("行的内衬与间隙仍是折叠命中区", async () => {
    renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: DIR_A,
      recentWorkdirs: [DIR_A],
    });
    sendCommand("desktopSessionTree", {
      groups: [
        {
          host: "local",
          workdir: DIR_A,
          sessions: [treeSession("s1", "会话一")],
        },
      ],
    });
    sendCommand("setInitialState", initialState);

    const group = screen.getByTestId(`desktop-session-group-local:${DIR_A}`);
    const header = group.querySelector(".desktop-session-group-header")!;
    const titlebar = group.querySelector(".desktop-session-group-titlebar")!;
    expect(header.getAttribute("aria-expanded")).toBe("true");

    // 左右内衬与两件控件之间那 4px 属于 titlebar 自己而不是折叠按钮：点在这里
    // 也必须折叠（titlebar 是 <div>，没有 button 的内衬）。直接派发到容器上，
    // 复现「点在容器内衬」这一命中（userEvent.click 会打在行中央那颗按钮上）。
    titlebar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.poll(() => header.getAttribute("aria-expanded")).toBe("false");
  });
});
