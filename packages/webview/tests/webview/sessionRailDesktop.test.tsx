import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  act,
  fireEvent,
  screen,
  sendCommand,
  sendHostMessage,
  waitFor,
  within,
} from "./test-utils";
import type { ContextBreakdown } from "wave-agent-sdk/types";
import { fixtures } from "wave-webview-fixtures";
import {
  FIRST_USER_MESSAGE,
  bootDesktop,
  bootDesktopInSession,
  isVisible,
  lastSent,
  renderDesktopApp,
  sentCommands,
  resetHostTier,
  resetPanelState,
  twoFrames,
} from "./desktopHarness";
import { SESSION_RAIL_WIDTH } from "../../src/components/SessionRail";

/**
 * 对话信息栏在真桌面端布局里的落位（spec desktop-session-rail.md 场景 1/5/11）。
 *
 * 判据一律按**实测行宽**走：本套件跑在真 Chromium 里，行宽是真的（侧栏、分屏、
 * 面板都占位），所以这里能钉住「列贴在行右缘、宽 280、和右侧面板并存」这三件事；
 * 两条阈值（640 / 900）由 sessionRail.test.tsx 的函数级用例穷举。
 */
const RAIL = '[data-testid="session-rail"]';
const PANEL = '[data-testid="desktop-panel-slot"]';

beforeEach(() => {
  // 偏好默认显示（spec 场景 18）：不写这颗键，下面几条正好顺带钉住「没动过偏好
  // 时列就是显示的」，同时它们量的是列本身的落位。
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  resetHostTier();
  resetPanelState();
});

/** 这一端发出去几笔构成请求 —— 「会不会重复发」只能靠条数回答。 */
function breakdownCount(vscode: { postMessage: unknown }) {
  return sentCommands(vscode).filter(
    (message) => message.command === "getContextBreakdown",
  ).length;
}

/** 打开一个空的文件面板：面板槽随之展开并占宽。 */
async function openFilePanel() {
  fireEvent.click(screen.getByTestId("panel-toggle-btn"));
  fireEvent.click(screen.getByTestId("panel-empty-item-file"));
  await twoFrames();
}

describe("对话信息栏 · 桌面端落位", () => {
  it("新对话页整列不出现：顶栏 ⓘ 也不挂，也不为它取数", async () => {
    const { vscode } = renderDesktopApp();
    bootDesktop({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 还没有可见消息＝新对话页：这一列此刻不可能出现，所以列本身、顶栏那颗开关、
    // 以及它自己的取数三样都不该发生（spec desktop-session-rail.md 场景 55）。
    expect(document.querySelector(RAIL)).toBeNull();
    expect(screen.queryByTestId("rail-toggle-btn")).toBeNull();
    expect(
      sentCommands(vscode).some(
        (message) => message.command === "getMcpServers",
      ),
    ).toBe(false);

    // 发出第一条消息后，列按偏好（这个套件开着它）与行宽照常出现，不需要用户再点
    // 一次开关（场景 54）。
    act(() =>
      sendCommand("updateMessages", { messages: [FIRST_USER_MESSAGE] }),
    );
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeTruthy();
    expect(screen.getByTestId("rail-toggle-btn")).toBeTruthy();
  });

  it("面板关着时贴在行右缘，宽 280", async () => {
    renderDesktopApp();
    bootDesktopInSession({});
    // 列里目前唯一一块内容（上下文用量）是列本身存在的条件：没有它，整列按
    // spec 场景 9 不渲染。真机上这来自宿主推送的 `contextUsage`。
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    const row = document.querySelector(".chat-container");
    const rail = document.querySelector(RAIL);
    expect(row).toBeTruthy();
    expect(rail).toBeTruthy();

    const rowRect = (row as Element).getBoundingClientRect();
    const railRect = (rail as Element).getBoundingClientRect();
    expect(Math.round(railRect.width)).toBe(SESSION_RAIL_WIDTH);
    // 贴右缘：允许 1px 的分隔线/亚像素误差
    expect(Math.abs(railRect.right - rowRect.right)).toBeLessThanOrEqual(1);
    // 不遮挡对话列
    expect(railRect.left).toBeGreaterThanOrEqual(rowRect.left);
    expect(screen.getByText("对话信息")).toBeTruthy();
    // 列头不能被对话顶栏盖住：欢迎页的顶栏是浮层（absolute + z-index 5），列的
    // 顶部必须让到它下面的同一条线（与面板槽位共用 --desktop-panel-top-offset）。
    const headerRect = (
      document.querySelector(".chat-header") as Element
    ).getBoundingClientRect();
    const titleRect = (
      document.querySelector(".session-rail-title") as Element
    ).getBoundingClientRect();
    expect(titleRect.top).toBeGreaterThanOrEqual(headerRect.bottom);
  });

  it("打开右侧面板后两列并存，面板在列的左边", async () => {
    // 两态口径：面板开着时剩余行宽要 ≥ 900（正文舒适宽 620 + 列 280）。自动铺宽
    // 是 40/60 分栏（面板占行宽六成），剩余就只等于行宽的四成 —— 只有行宽 ≥ 2250
    // 才并存：2800 的窗口行宽约 2539、面板约 1523，剩约 1016。1920 屏上默认分栏
    // 必然让位，那一档由下面「整列让位」那条用例钉。
    await page.viewport(2800, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    // 列里目前唯一一块内容（上下文用量）是列本身存在的条件：没有它，整列按
    // spec 场景 9 不渲染。真机上这来自宿主推送的 `contextUsage`。
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    await openFilePanel();

    expect(isVisible(PANEL)).toBe(true);
    expect(isVisible(RAIL)).toBe(true);
    const railRect = (
      document.querySelector(RAIL) as Element
    ).getBoundingClientRect();
    const panelRect = (
      document.querySelector(PANEL) as Element
    ).getBoundingClientRect();
    expect(panelRect.right).toBeLessThanOrEqual(railRect.left + 1);
    // 面板不许把列挤出窗口：面板的有效宽度要先让出这 280（否则列会跑到行右缘
    // 之外、被窗口裁掉，而上面那条「面板在列左边」照样成立——所以这里必须单独
    // 钉住列自己还贴在行右缘）。
    const rowRect = (
      document.querySelector(".chat-container") as Element
    ).getBoundingClientRect();
    expect(Math.abs(railRect.right - rowRect.right)).toBeLessThanOrEqual(1);
    expect(railRect.right).toBeLessThanOrEqual(window.innerWidth);
  });

  it("顶栏 ⓘ 双向切换：收起后入口还在、再点一下回来，偏好跟着落盘", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    // 列里目前唯一一块内容（上下文用量）是列本身存在的条件：没有它，整列按
    // spec 场景 9 不渲染。真机上这来自宿主推送的 `contextUsage`。
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();
    await openFilePanel();

    // 收起：列消失、面板不受影响，入口仍留在顶栏（这是与「按钮放列里」的关键
    // 差别 —— 放列里收起来就找不回来了，屏幕上再无第二处能打开它）。
    fireEvent.click(screen.getByTestId("rail-toggle-btn"));
    await twoFrames();

    expect(document.querySelector(RAIL)).toBeNull();
    expect(isVisible(PANEL)).toBe(true);
    expect(screen.getByLabelText("显示对话信息栏")).toBeTruthy();
    // 关 = 偏离默认态（默认是显示），所以键落 "0"
    expect(window.localStorage.getItem("wave.chat.sessionRailShown")).toBe("0");

    // 手动收起改的是偏好：面板关掉也不会自己弹回来（场景 5）
    // 关掉最后一个标签 —— 面板槽才会整块卸载。只点面板那颗开关是「折叠」：标签
    // 还留着，槽位仍以 display:none 挂载保活，一点宽度都不占（rail 的判据只看
    // `panelExpanded`，不看还剩几个 tab —— 见 ChatApp 的 sessionRailPanelOpen）。
    fireEvent.click(
      document.querySelector('[data-testid^="panel-tab-close-"]') as Element,
    );
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();

    // 再点同一颗就回来了：偏好写回默认值（显示）所以键被清掉，列重新出现（这一刻放得下）
    fireEvent.click(screen.getByTestId("rail-toggle-btn"));
    await twoFrames();
    expect(
      window.localStorage.getItem("wave.chat.sessionRailShown"),
    ).toBeNull();
    expect(document.querySelector(RAIL)).toBeTruthy();
  });
});

/**
 * 七张卡的装配（spec desktop-session-rail.md「列里首批承载的卡片」）。
 *
 * 卡的内部样式与判空在各自的单测里钉；这里钉的是**接线**：ChatApp 把这一轮的
 * 状态摆进列里之后，七张卡是不是真的各就各位。数据一律从既有消息注入 —— 与真机
 * 同一条路（updateTasks / updateBackgroundTasks / mcpServersResponse /
 * contextUsage，外加桌面 RPC 的回包）。模型与权限模式只在输入框底栏改，不占列里
 * 的卡（同一个故事：列里不出现设置卡）。
 *
 * 「本次用量」卡已被删掉（用户拍板：不补任何替代入口），所以这里顺带钉住它不再
 * 出现在列里。
 */
describe("对话信息栏 · 七张卡在真桌面布局里", () => {
  /** 一条「本会话动过这个文件」的助手消息：产出卡靠它。 */
  const fileTouched = {
    id: "m1",
    role: "assistant",
    content: "",
    blocks: [
      {
        type: "tool",
        id: "b1",
        name: "Write",
        stage: "end",
        success: true,
        parameters: JSON.stringify({ file_path: "src/main.ts" }),
        compactParams: "src/main.ts",
        shortResult: "Wrote src/main.ts",
      },
    ],
  };

  const CARD_IDS = [
    "environment",
    "progress",
    "backgroundTasks",
    "outputs",
    "context",
    "connectors",
  ];

  it("七类数据都有时七张卡都画出来，顺序就是装配顺序", async () => {
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({
      workdir: "/Users/dev/projects/wave-agent",
      messages: [fileTouched],
    });
    // 连接器卡按会话归属（spec desktop-session-rail.md 场景 27–29）：这条会话要有
    // 自己的 id，宿主回包/推送才认得出这份 MCP 列表是谁的。
    act(() =>
      sendCommand("updateCurrentSession", {
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/tmp/test",
          createdAt: new Date(),
          lastActiveAt: new Date(),
          latestTotalTokens: 0,
        },
      }),
    );
    act(() =>
      sendCommand("configuredModels", {
        models: [],
        currentModel: "claude-sonnet-4-5",
      }),
    );
    act(() =>
      sendCommand("updateTasks", {
        tasks: [{ id: "t1", subject: "写测试", status: "in_progress" }],
      }),
    );
    act(() =>
      sendCommand("updateBackgroundTasks", {
        tasks: [
          {
            id: "b1",
            type: "bash",
            status: "running",
            startTime: Date.now(),
            command: "pnpm test",
          },
        ],
      }),
    );
    act(() =>
      sendCommand("mcpServersResponse", {
        sessionId: "s1",
        servers: [{ name: "filesystem", status: "connected", toolCount: 3 }],
      }),
    );
    // 宿主推来的用量快照就是环与上下文卡的唯一来源（percent + 同一份里的
    // tokens / window），所以这里一条消息就够两张卡。
    act(() =>
      sendCommand("contextUsage", {
        percent: 42,
        tokens: 84_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    // 桌面 RPC：列显示时问一次，这里按真机的回包路径答应。两处细节：
    // 1) 按 sentCommands 里真实出现过的 requestId 逐条答（而不是自己造一个）——
    //    「哪个实例发的、发了几个」由另外那条用例钉住，这里只管回执，别把两件事
    //    耦合在一起；
    // 2) 判据用「轮询到卡出现」而不是「答一次就算」—— 会话绑定/生成态变化会让刷新
    //    键前进、列再问一次。
    const pendingOf = (command: string) =>
      [
        ...new Set(
          sentCommands(vscode)
            .filter((message) => message.command === command)
            .map((message) => message.requestId),
        ),
      ].filter((requestId) => requestId !== undefined);
    // 「本次用量」卡已删：列不再问那条用量 RPC，也不该再画出那张卡（用户拍板
    // 不补任何替代入口）。
    expect(pendingOf("desktopGetSessionUsage")).toEqual([]);
    expect(
      document.querySelector('[data-testid="session-rail-card-usage"]'),
    ).toBeNull();

    // 画出来的列只有一份：桌面端 root 与 pane 两个实例都会跑 ChatApp 的渲染体，
    // 只有真挂了对话列、且放得下这一列的那个才画（取数同条件，见 ChatApp 里
    // sessionRailDataEnabled 的注释）。
    expect(
      document.querySelectorAll('[data-testid="session-rail"]'),
    ).toHaveLength(1);

    for (const id of CARD_IDS) {
      expect(
        document.querySelector(`[data-testid="session-rail-card-${id}"]`),
        id,
      ).toBeTruthy();
    }
    // 顺序 = ChatApp 的装配顺序（还没有用户排序偏好）
    const drawn = [
      ...document.querySelectorAll('[data-testid^="session-rail-card-"]'),
    ]
      .map((node) => node.getAttribute("data-testid")!)
      .map((testid) => testid.replace("session-rail-card-", ""))
      .filter((id) => !id.includes("-"));
    expect(drawn).toEqual(CARD_IDS);
  });

  it("产出卡只列写出的文件，行尾是本会话写它的增删行数（场景 65–66）", async () => {
    renderDesktopApp();
    bootDesktopInSession({
      workdir: "/Users/dev/projects/wave-agent",
      messages: [
        // 只读过、没写过：不进产出卡（它仍在右侧面板的「当前对话的文件」清单里）。
        {
          id: "m-read",
          role: "assistant",
          content: "",
          blocks: [
            {
              type: "tool",
              id: "b-read",
              name: "Read",
              stage: "end",
              success: true,
              parameters: JSON.stringify({ file_path: "src/read-only.ts" }),
            },
          ],
        },
        // 写出过：行尾的 +N −M 取自工具结果的 linesAdded / linesRemoved。
        {
          id: "m-write",
          role: "assistant",
          content: "",
          blocks: [
            {
              type: "tool",
              id: "b-write",
              name: "Write",
              stage: "end",
              success: true,
              parameters: JSON.stringify({ file_path: "src/main.ts" }),
              data: {
                type: "create",
                filePath: "src/main.ts",
                linesAdded: 12,
                linesRemoved: 0,
              },
            },
          ],
        },
      ],
    });
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    const card = screen.getByTestId("session-rail-card-outputs");
    // 只有写出的那一个文件：读过的那份不占行，摘要也只算写出的。
    expect(
      within(card)
        .getAllByTestId(/^outputs-row-/)
        .map((row) => row.textContent),
    ).toEqual(["main.ts+12−0"]);
    expect(within(card).getByText("1 个")).toBeTruthy();
  });

  it("后台任务就地停：走的是与右侧面板同一条宿主命令（场景 57–60）", async () => {
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({ workdir: "/Users/dev/projects/wave-agent" });
    act(() =>
      sendCommand("updateBackgroundTasks", {
        tasks: [
          {
            id: "b1",
            type: "bash",
            status: "running",
            startTime: Date.now(),
            command: "pnpm test",
          },
        ],
      }),
    );
    await twoFrames();

    // 后台任务卡：运行中的行右侧那颗「停止」。
    const tasksCard = screen.getByTestId("session-rail-card-backgroundTasks");
    const stop = within(tasksCard).getByTestId(
      "session-rail-background-task-stop",
    );
    fireEvent.click(stop);
    expect(lastSent(vscode, "stopBackgroundTask")).toMatchObject({
      command: "stopBackgroundTask",
      taskId: "b1",
    });
    // 命令已发出、回执未到：图标换转圈并禁用，同一时刻只有这一条（场景 58/60）。
    expect(stop.getAttribute("data-stopping")).toBe("true");
    expect(stop.getAttribute("aria-label")).toBe("正在停止任务");
    expect(stop.hasAttribute("disabled")).toBe(true);

    // 宿主回执到了就恢复可点的「停止」—— 状态以宿主为准，不在本地自己猜（场景 59）。
    act(() => sendCommand("backgroundTaskStopped", { taskId: "b1" }));
    await twoFrames();
    const restored = within(tasksCard).getByTestId(
      "session-rail-background-task-stop",
    );
    expect(restored.getAttribute("data-stopping")).toBeNull();
    expect(restored.getAttribute("aria-label")).toBe("停止任务");
    expect(restored.hasAttribute("disabled")).toBe(false);
  });

  it("偏好关掉后：数据齐全也不出列、也不为它取数", async () => {
    window.localStorage.setItem("wave.chat.sessionRailShown", "0");
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({ workdir: "/Users/dev/projects/wave-agent" });
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    expect(document.querySelector(RAIL)).toBeNull();
    // 列收起时不该有 RPC 往返（spec 场景 9：整列不渲染，不为它取数）
    expect(lastSent(vscode, "desktopGetSessionUsage")).toBeUndefined();
  });

  it("卡上的「⋯」能隐藏并恢复：列注入的动作真的接到了这张卡", async () => {
    // 包装卡（<EnvironmentCard id="environment">）自身带一层壳，列注入的三个动作
    // 要透传到它内部那个 SessionRailCard 才生效 —— 这条钉住那层透传，否则「⋯」
    // 永远不出现、排序/隐藏是一套死代码。
    renderDesktopApp();
    bootDesktopInSession({ workdir: "/Users/dev/projects/wave-agent" });
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    expect(
      document.querySelector('[data-testid="session-rail-card-environment"]'),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("session-rail-card-environment-more"));
    fireEvent.click(screen.getByTestId("session-rail-card-environment-hide"));
    await twoFrames();

    expect(
      document.querySelector('[data-testid="session-rail-card-environment"]'),
    ).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem("wave.chat.sessionRailHidden") || "[]",
      ),
    ).toContain("environment");
    // 被隐藏之后仍留一行恢复入口（否则隐藏不可逆）
    expect(screen.getByTestId("session-rail-hidden-note")).toBeTruthy();

    fireEvent.click(screen.getByText(/恢复/));
    await twoFrames();
    expect(
      document.querySelector('[data-testid="session-rail-card-environment"]'),
    ).toBeTruthy();
  });
});

/**
 * 环境卡在一个**起手就在工作树里**的会话上的三行（spec 场景 39/42）。
 *
 * 桌面端勾 worktree 新建 / 恢复的会话，CLI 的会话目录本身就是那个工作树 ——
 * 「起点目录」只能靠宿主随 pane 下发的 `repoRoot` 认，否则文件夹行会写成工作树
 * 目录、工作树行整行消失；分支行也一样，它得按工作树查，选择器认的那个「最近打开
 * 的目录」里根本没有工作树路径（2026-12-01 真机：整行不出现）。
 */
describe("对话信息栏 · 工作树会话的环境卡", () => {
  const REPO = "/Users/dev/projects/wave-agent";
  const WORKTREE = "/Users/dev/projects/wave-agent/.wave/worktrees/feat-rail";

  // 名字那一段：复制键包着 Tooltip，气泡文案（「复制路径」）常驻 DOM，直接读整格
  // textContent 会连它一起读进来。没有复制键的行（分支）就退回整格。
  const primaryOf = (testid: string) => {
    const primary = document.querySelector(
      `[data-testid="${testid}"] .session-rail-row-primary`,
    );
    return (
      primary?.querySelector(".session-rail-env-row-text") ?? primary
    )?.textContent?.trim();
  };

  it("文件夹给主仓、工作树只作分支行尾的标注、分支按工作树查", async () => {
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({ workdir: REPO });
    act(() =>
      sendHostMessage(
        fixtures.desktopPanes({
          panes: [
            {
              paneId: "pane-1",
              sessionId: "s1",
              row: 0,
              host: "local",
              width: 1,
              sessionCwd: WORKTREE,
              workspaceRoot: WORKTREE,
              repoRoot: REPO,
            },
          ],
          focusedPaneId: "pane-1",
        }),
      ),
    );
    act(() =>
      sendCommand("setInitialState", {
        messages: [FIRST_USER_MESSAGE],
        paneId: "pane-1",
      }),
    );
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 分支查询问的是工作树目录（选择器那条问的是最近打开的仓库，问不到它）
    const queriedWorkdirs = sentCommands(vscode)
      .filter((message) => message.command === "desktopListGitBranches")
      .map((message) => message.workdir);
    expect(queriedWorkdirs).toContain(WORKTREE);
    expect(queriedWorkdirs).toContain(REPO);

    act(() =>
      sendCommand("desktopGitBranches", {
        workdir: WORKTREE,
        paneId: "pane-1",
        result: { branches: ["feat-rail", "main"], current: "feat-rail" },
      }),
    );
    await twoFrames();

    // 文件夹 = 起点（主仓）；工作树不长新行，只在分支行尾挂一枚标注。
    expect(primaryOf("environment-row-directory")).toBe("wave-agent");
    expect(screen.queryByTestId("environment-row-worktree")).toBeNull();
    expect(primaryOf("environment-row-branch")).toBe("feat-rail");
    expect(screen.getByTestId("environment-worktree-badge").textContent).toBe(
      "Worktree",
    );
  });

  /**
   * 同一张卡、同一个会话形态，只是绑在 SSH 主机上（spec 场景 7，2026-12-15 改
   * 口径）：远端建工作树本来就是产品既有路径，工作树路径由那台机器的 CLI 报回，
   * 渲染端不再按 `hostKind` 分档 —— 早先这里会整枚标注消失，只剩分支名。
   */
  it("绑在 SSH 主机上时照样有这枚标注，title 是远端的绝对路径", async () => {
    renderDesktopApp();
    bootDesktopInSession({ workdir: REPO });
    act(() =>
      sendCommand("desktopWorkdirState", {
        workdir: REPO,
        host: "ssh:build-01",
        hosts: ["ssh:build-01"],
        hostOptions: [
          { id: "local", label: "本地", kind: "local" },
          { id: "ssh:build-01", label: "build-01", kind: "ssh" },
        ],
        recentWorkdirs: [REPO],
      }),
    );
    act(() =>
      sendHostMessage(
        fixtures.desktopPanes({
          panes: [
            {
              paneId: "pane-1",
              sessionId: "s1",
              row: 0,
              host: "ssh:build-01",
              hostLabel: "build-01",
              width: 1,
              sessionCwd: WORKTREE,
              workspaceRoot: WORKTREE,
              repoRoot: REPO,
            },
          ],
          focusedPaneId: "pane-1",
        }),
      ),
    );
    act(() =>
      sendCommand("setInitialState", {
        messages: [FIRST_USER_MESSAGE],
        paneId: "pane-1",
      }),
    );
    act(() =>
      sendCommand("desktopGitBranches", {
        workdir: WORKTREE,
        paneId: "pane-1",
        result: { branches: ["feat-rail", "main"], current: "feat-rail" },
      }),
    );
    await twoFrames();

    // 主机行仍是宿主给的名字，不拼工作树名。
    expect(primaryOf("environment-row-place")).toBe("build-01");
    // 文件夹行仍是起点目录（主仓），工作树只作分支行尾那枚标注。
    expect(primaryOf("environment-row-directory")).toBe("wave-agent");
    expect(primaryOf("environment-row-branch")).toBe("feat-rail");
    expect(
      screen.getByTestId("environment-worktree-badge").getAttribute("title"),
    ).toBe(WORKTREE);
  });
});

/**
 * 偏好开着、此刻却看不见的那一刻（spec 场景 17）。
 *
 * 窄窗里列自动让位，此时点 ⓘ 屏幕上不会有任何变化 —— 那颗按钮的 tooltip 要说明
 * 原因，否则读起来就是「点了没反应」。按钮语义不变：它记的是偏好，点了仍然是关。
 */
describe("对话信息栏 · 窄窗里 ⓘ 的说明", () => {
  it("放不下时 tooltip 说明原因，按钮仍是「关」的方向", async () => {
    // 行宽要在 640 以下（列宽 280 + 正文最小 360）：这个窗口下侧栏收起也够窄，
    // 侧栏没收起就更窄。
    await page.viewport(560, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    expect(document.querySelector(RAIL)).toBeNull();

    const btn = screen.getByTestId("rail-toggle-btn");
    // 偏好没被布局改写：aria-expanded 仍是 true，label 仍是「隐藏」
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText("隐藏对话信息栏")).toBeTruthy();

    await act(async () => {
      fireEvent.mouseEnter(btn.closest(".tooltip-container") as HTMLElement);
    });
    await waitFor(() => {
      const tooltip = document.querySelector(".tooltip-box.visible");
      expect(tooltip).not.toBeNull();
      expect(tooltip).toHaveTextContent("窗口放不下，拉宽后显示");
    });
  });
});

/**
 * 取数只由**真画出这一列**的实例发起（#3206）。
 *
 * 桌面端同一份文档里同时挂着 root 实例（`paneId` 未定义，只画 DesktopShell）与
 * 各 pane 的实例。root 那个永远量不到行宽（对话列压根没挂），而几何判据把「还没
 * 量到」当成「放得下」（首帧先画出来的取舍，见 SessionRail 的 placement）——于是
 * 它一路放行，跟着 pane 各发两次 getMcpServers，而画出来的列只有一份。
 */
describe("对话信息栏 · 取数只由画出这一列的实例发起", () => {
  it("分屏常驻时窗口级取数只发一次，root 实例一条都不发", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    // 连接器卡的取数按会话发起（spec 场景 27–29）：没有会话 id 的 pane 不会问
    // getMcpServers，这里给它一条会话，才谈得上「只取一次」。
    bootDesktopInSession({});
    // 同上一套：连接器卡按会话归属，没有会话 id 的 pane 不会问 getMcpServers。
    act(() =>
      sendCommand("updateCurrentSession", {
        session: {
          id: "s1",
          sessionType: "main",
          workdir: "/tmp/test",
          createdAt: new Date(),
          lastActiveAt: new Date(),
          latestTotalTokens: 0,
        },
      }),
    );
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 先钉住列真在屏上：否则「只取一次」是拿「什么都没画」换来的。
    expect(document.querySelector(RAIL)).toBeTruthy();

    const of = (command: string) =>
      sentCommands(vscode).filter((message) => message.command === command);
    // getMcpServers 本身不带 paneId（窗口级命令），只能按条数钉。
    expect(of("getMcpServers")).toHaveLength(1);
    // 上下文卡的数走推送，「本次用量」卡删掉之后没人再要那条用量 RPC；这里一条
    // 会话级取数都不该出现。
    expect(of("desktopGetSessionUsage")).toHaveLength(0);
    expect(of("desktopGetWorkspaceDiff")).toHaveLength(0);
  });
});

/**
 * 上下文卡的「实时 + 同源」（spec desktop-session-rail.md「上下文卡」）。
 *
 * 一张卡的百分比和 tokens 行必须出自**同一次推送**：宿主把三个数放进同一份
 * `contextUsage` 发下来（percent 是拿窗口当分母算好的），卡片不再去另一条 RPC
 * 借一个分母不同的百分比来凑。这里只用**真实形状**的 payload（percent 与
 * tokens/window 自洽）钉两件事：一份数据驱动两行、下一次推送直接改两行 —— 不必
 * 等回合结束，也不会有「百分比已经变了、tokens 还是上一轮」的中间态。
 */
describe("对话信息栏 · 上下文卡读同一次推送", () => {
  const CARD = '[data-testid="session-rail-card-context"]';

  it("一份 payload 同时驱动摘要百分比与 tokens 行，下一次推送两行一起变", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    // 84,000 / 200,000 = 42%：宿主那份 payload 自己就是自洽的。
    act(() =>
      sendCommand("contextUsage", {
        percent: 42,
        tokens: 84_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    const card = () => document.querySelector(CARD) as HTMLElement | null;
    expect(card()).toBeTruthy();
    expect(card()!.textContent).toContain("42%");
    // 卡里是紧凑写法（千分位留给 /context 浮层那份精确读数，场景 83）。
    expect(card()!.textContent).toContain("84k / 200k");

    // 下一轮（流式途中也行）：宿主再推一份就够，两行一起前进。
    act(() =>
      sendCommand("contextUsage", {
        percent: 47,
        tokens: 94_000,
        window: 200_000,
      }),
    );
    await twoFrames();
    expect(card()!.textContent).toContain("47%");
    expect(card()!.textContent).toContain("94k / 200k");
  });

  it("桌面端环只画环、百分比只写在卡头（同一个数不写两遍）", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() =>
      sendCommand("contextUsage", {
        percent: 42,
        tokens: 84_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    // 环照旧在屏上（它是 `/context` 浮层的入口），但环旁不写百分比 —— 照 CC 桌面端：
    // 同一个数已经写在上下文卡的卡头上，环再写一遍就是同一个读数出现两次，还可能被
    // 当成两处口径不同的数（spec ui/context-usage-indicator.md 场景 8）。
    const ring = document.querySelector(".compress-context-button");
    expect(ring).not.toBeNull();
    expect(document.querySelector(".compress-context-pct")).toBeNull();
    // 数字没画，但读得到：无障碍名与悬停气泡都还是那一句。
    expect(ring?.getAttribute("aria-label")).toBe("上下文已使用 42%");

    const card = document.querySelector(CARD) as HTMLElement | null;
    const summary = card?.querySelector(".session-rail-context-summary");
    expect(summary?.textContent).toBe("42% 已用");
    // 两处同一个数：环的无障碍名里那个百分比，正是卡头那行去掉后缀。
    expect(ring?.getAttribute("aria-label")).toBe(
      `上下文已使用 ${summary?.textContent?.replace(" 已用", "")}`,
    );
  });

  it("rail 让位之后环也不补回百分比（判据是宿主，不是 rail 在不在屏）", async () => {
    // 行宽收到 560：列放不下、整列让位（场景 34–40）。环上的数字不随列回来 ——
    // 判据是「宿主是桌面端」而不是「rail 在不在屏」：曾按后者实现过一版，rail 一
    // 出现数字就消失、收起又回来，看着像读数丢了（spec ui/context-usage-indicator
    // 场景 8，2026-12-12 现场反馈）。
    await page.viewport(560, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() =>
      sendCommand("contextUsage", {
        percent: 42,
        tokens: 84_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    expect(document.querySelector(RAIL)).toBeNull();
    const ring = document.querySelector(".compress-context-button");
    expect(ring).not.toBeNull();
    expect(document.querySelector(".compress-context-pct")).toBeNull();
    // 数字仍读得到：无障碍名照旧带着它。
    expect(ring?.getAttribute("aria-label")).toBe("上下文已使用 42%");
  });

  it("老宿主只发 percent：百分比照常，tokens 行不画", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    const card = document.querySelector(CARD) as HTMLElement | null;
    expect(card).toBeTruthy();
    expect(card!.textContent).toContain("42%");
    // 缺字段 = 「这一份没说」，不是 0 —— 宁缺一行，也不写「0 / 0 tokens」。
    expect(
      document.querySelector('[data-testid="session-rail-context-tokens"]'),
    ).toBeNull();
  });

  it("压缩收尾推来 0 时卡留在原处换一行灰字，新用量落地就换回来（场景 46/88）", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() =>
      sendCommand("contextUsage", {
        percent: 92,
        tokens: 184_000,
        window: 200_000,
      }),
    );
    await twoFrames();
    const card = () => document.querySelector(CARD) as HTMLElement | null;
    expect(card()!.textContent).toContain("92%");

    // 自动压缩收尾：SDK 在 `compactMessagesAndUpdateSession` 末尾把已用 tokens 归零，
    // 宿主照数推 0 —— 而这一轮的第一次真实用量还要等几秒（2026-12-02 现场反馈的那几秒）。
    act(() => sendCommand("startStreaming"));
    act(() =>
      sendCommand("contextUsage", { percent: 0, tokens: 0, window: 200_000 }),
    );
    await twoFrames();

    // 卡不许消失（列里下面几张卡会跟着上下跳一次），也不许留 92%、更不许画「0%」。
    expect(card()).toBeTruthy();
    expect(card()!.textContent).not.toContain("%");
    expect(
      screen.getByTestId("session-rail-context-hint").textContent,
    ).toContain("下一次响应后显示新的用量。");

    // 这一轮第一次响应回来：换回百分比、用量条与 tokens 行。
    act(() =>
      sendCommand("contextUsage", {
        percent: 18,
        tokens: 36_000,
        window: 200_000,
      }),
    );
    await twoFrames();
    expect(card()!.textContent).toContain("18%");
    expect(card()!.textContent).toContain("36k / 200k");
    expect(screen.queryByTestId("session-rail-context-hint")).toBeNull();
  });

  it("卡头只留折叠箭头：收起只收正文，卡里没有第二个通往明细的入口（场景 84）", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() =>
      sendCommand("contextUsage", {
        percent: 42,
        tokens: 84_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    const card = document.querySelector(CARD) as HTMLElement;
    const body = () => card.querySelector(".session-rail-card-body");
    const dialog = () =>
      document.querySelector('[data-testid="context-dialog"]');

    // 卡头只有折叠开关：整列的「打开面板」箭头 2026-12-13 下线（规格场景 81）。
    expect(body()).not.toBeNull();
    expect(dialog()).toBeNull();

    fireEvent.click(card.querySelector(".session-rail-card-toggle") as Element);
    await twoFrames();
    expect(body()).toBeNull();
    // 收起只收正文，浮层不会被顺手打开。
    expect(dialog()).toBeNull();

    // 卡里也不放「完整明细」：明细从用量环 / `/context` 进（CC 的 rail 卡底同样
    // 只有「压缩对话」）。
    expect(screen.queryByTestId("session-rail-context-detail")).toBeNull();
  });

  /** 一份自洽的构成报告：三个 used 分类，够画出分段条与图例。 */
  const BREAKDOWN: ContextBreakdown = {
    model: "test-model",
    contextWindow: 200_000,
    autoCompactThreshold: 167_000,
    maxOutputTokens: 8_000,
    usedTokens: 28_000,
    measured: true,
    usedPercent: 14,
    categories: [
      {
        id: "systemPrompt",
        kind: "used",
        name: "System prompt",
        tokens: 6_000,
      },
      { id: "messages", kind: "used", name: "Messages", tokens: 20_000 },
      { id: "skills", kind: "used", name: "Skills", tokens: 2_000 },
      { id: "free", kind: "free", name: "Free space", tokens: 172_000 },
    ],
    mcpTools: [],
    systemTools: [],
    skills: [],
    agents: [],
    memoryFiles: [],
    errors: [],
  };

  it("列在屏上时另取一份构成报告，回包后卡里出现分段条与图例（场景 77/80）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    act(() =>
      sendCommand("contextUsage", {
        percent: 14,
        tokens: 28_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    // 用量仍只读推送；构成是**另取**的一份，列在屏上、这一轮空闲时问一次。
    const request = lastSent(vscode, "getContextBreakdown");
    expect(request).toBeTruthy();

    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: request!.requestId as string,
        breakdown: BREAKDOWN,
      }),
    );
    await twoFrames();

    const card = document.querySelector(CARD) as HTMLElement | null;
    // 回包按 requestId 认领后落进卡里：分段条 + 图例（used 按体积降序）。
    expect(
      card!.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(4);
    expect(
      document.querySelector(
        '[data-testid="session-rail-context-category-messages"]',
      ),
    ).toBeTruthy();
    expect(card!.textContent).toContain("对话消息");
    // 分段条替掉了单色条，不再是那个 progressbar。
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("构成报告取不到时退回单色条，不报错也不整卡消失（场景 79）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 14, tokens: 28_000 }));
    await twoFrames();

    const request = lastSent(vscode, "getContextBreakdown");
    expect(request).toBeTruthy();
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: request!.requestId as string,
        error: "No active session",
      }),
    );
    await twoFrames();

    const card = document.querySelector(CARD) as HTMLElement | null;
    expect(card).toBeTruthy();
    expect(card!.textContent).toContain("14%");
    // 失败是「这份增强没了」，不是要用户处理的事：卡里不出现错误文案、也不留空白。
    expect(card!.textContent).not.toContain("No active session");
    expect(
      document.querySelector('[data-testid="session-rail-context-legend"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="session-rail-context-meter-fill"]'),
    ).toBeTruthy();
  });

  /** 一条会话的元数据（切会话时宿主随 setInitialState 下发的那一份）。 */
  function sessionMeta(id: string) {
    return {
      id,
      sessionType: "main" as const,
      workdir: "/tmp/test",
      createdAt: new Date(),
      lastActiveAt: new Date(),
      latestTotalTokens: 0,
    };
  }

  /** 侧栏会话树里的一条（与 setInitialState 的会话元数据不是一个形状）。 */
  function sidebarSession(id: string) {
    return {
      sessionId: id,
      title: id,
      lastActiveAt: Date.now(),
      hasWorktree: false,
    };
  }

  /**
   * 切到另一条会话：宿主先推会话树（树里的会话都算「活着」，它们的会话快照 ——
   * 包括构成报告 —— 不会被 prune 掉），再推 panes（绑定），最后推快照（元数据）。
   */
  function switchToSession(sessionId: string, treeIds: string[] = [sessionId]) {
    act(() =>
      sendHostMessage(
        fixtures.desktopSessionTree({
          groups: [
            {
              host: "local",
              workdir: "/tmp/test",
              sessions: treeIds.map(sidebarSession),
            },
          ],
        }),
      ),
    );
    act(() =>
      sendHostMessage(
        fixtures.desktopPanes({
          panes: [
            { paneId: "pane-1", sessionId, row: 0, host: "local", width: 1 },
          ],
          focusedPaneId: "pane-1",
        }),
      ),
    );
    act(() =>
      sendCommand("setInitialState", {
        paneId: "pane-1",
        messages: [FIRST_USER_MESSAGE],
        session: sessionMeta(sessionId),
      }),
    );
    // 切会话时宿主会清掉上一条的用量、再推这一条的：没有它上下文卡整卡不渲染
    // （场景 46），也就无从断言报告画在哪儿。
    act(() =>
      sendCommand("contextUsage", {
        percent: 14,
        tokens: 28_000,
        window: 200_000,
      }),
    );
  }

  it("切换会话不串台：上一条的构成不画到这一条上，切回来它自己那份还在（场景 85）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    switchToSession("s1", ["s1", "s2"]);
    act(() =>
      sendCommand("contextUsage", {
        percent: 14,
        tokens: 28_000,
        window: 200_000,
      }),
    );
    await twoFrames();

    const first = lastSent(vscode, "getContextBreakdown");
    expect(first).toBeTruthy();
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: first!.requestId as string,
        breakdown: BREAKDOWN,
      }),
    );
    await twoFrames();
    // 切会话可能让卡片节点重挂载，断言一律现查（拿着旧引用等于在量一个游离节点）。
    expect(
      document.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(4);

    // 切到 s2：这条会话还没取过构成 —— 宁可退回单色条，也不把 s1 那 4 段贴过来。
    switchToSession("s2", ["s1", "s2"]);
    await twoFrames();
    const second = lastSent(vscode, "getContextBreakdown");
    expect(second!.requestId).not.toBe(first!.requestId);
    expect(
      document.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(0);
    // s2 取到的是**它自己那份**（只有两段）：卡换成它，不再有 s1 那四段。
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: second!.requestId as string,
        breakdown: {
          ...BREAKDOWN,
          usedTokens: 20_000,
          usedPercent: 10,
          categories: [
            {
              id: "messages",
              kind: "used",
              name: "Messages",
              tokens: 20_000,
            },
            { id: "free", kind: "free", name: "Free space", tokens: 180_000 },
          ],
        },
      }),
    );
    await twoFrames();
    expect(
      document.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(2);

    // 切回 s1：手上那份镜像此时是 s2 的，卡要回到 s1 **自己存着的那份**（四段）——
    // 这就是「报告按会话存」在界面上的用处。
    switchToSession("s1", ["s1", "s2"]);
    await twoFrames();
    expect(document.querySelector(CARD)).toBeTruthy();
    expect(
      document.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(4);
    expect(screen.queryByTestId("session-rail-context-updated")).toBeNull();
  });

  it("切换会话不串台：上一条会话的 MCP 服务器不画到这一条上，切回来它自己那份还在（场景 27/28）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    switchToSession("s1", ["s1", "s2"]);
    act(() => sendCommand("contextUsage", { percent: 14 }));
    await twoFrames();

    // 宿主回了 s1 那一份：归属（sessionId）随回包一起下来。
    act(() =>
      sendHostMessage({
        command: "mcpServersResponse",
        sessionId: "s1",
        servers: [
          { name: "alpha", status: "connected" },
          { name: "beta", status: "connected" },
        ],
      }),
    );
    await twoFrames();
    expect(screen.getByTestId("connectors-row-0")).toHaveTextContent("alpha");

    // 切到 s2：它还没取过 —— 宁可整张卡不出现，也不把 s1 的 alpha/beta 贴过来。
    switchToSession("s2", ["s1", "s2"]);
    await twoFrames();
    expect(screen.queryByTestId("session-rail-card-connectors")).toBeNull();
    expect(screen.queryByTestId("connectors-row-0")).toBeNull();

    // s2 自己那份到了：卡里是它那台。
    act(() =>
      sendHostMessage({
        command: "mcpServersResponse",
        sessionId: "s2",
        servers: [{ name: "gamma", status: "connected" }],
      }),
    );
    await twoFrames();
    expect(screen.getByTestId("connectors-row-0")).toHaveTextContent("gamma");

    // 切回 s1：直接读它自己存着的那份，不再问宿主一次。
    const askedBefore = sentCommands(vscode).filter(
      (message) => message.command === "getMcpServers",
    ).length;
    switchToSession("s1", ["s1", "s2"]);
    await twoFrames();
    expect(screen.getByTestId("connectors-row-0")).toHaveTextContent("alpha");
    expect(
      sentCommands(vscode).filter(
        (message) => message.command === "getMcpServers",
      ).length,
    ).toBe(askedBefore);
  });

  it("别的会话的 MCP 推送落到它自己那一格：当前会话的卡不变，切过去时直接用它（场景 28/29）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    switchToSession("s1", ["s1", "s2"]);
    act(() => sendCommand("contextUsage", { percent: 14 }));
    await twoFrames();
    act(() =>
      sendHostMessage({
        command: "mcpServersResponse",
        sessionId: "s1",
        servers: [{ name: "alpha", status: "connected" }],
      }),
    );
    await twoFrames();

    // s2 在别处变了（分屏另一边的会话）：s1 的卡一个字都不变。
    act(() =>
      sendHostMessage({
        command: "mcpServersUpdate",
        sessionId: "s2",
        servers: [{ name: "delta", status: "connected" }],
      }),
    );
    await twoFrames();
    expect(screen.getByTestId("connectors-row-0")).toHaveTextContent("alpha");

    // 切到 s2：它已经有一份（就是刚才那条推送），立刻显示，不必再问宿主。
    const before = sentCommands(vscode).filter(
      (message) => message.command === "getMcpServers",
    ).length;
    switchToSession("s2", ["s1", "s2"]);
    await twoFrames();
    expect(screen.getByTestId("connectors-row-0")).toHaveTextContent("delta");
    expect(
      sentCommands(vscode).filter(
        (message) => message.command === "getMcpServers",
      ).length,
    ).toBe(before);
  });

  it("这一轮刷新失败时保留手上那份报告，卡里也不出现错误文案（场景 86）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    switchToSession("s1");
    act(() => sendCommand("contextUsage", { percent: 14, tokens: 28_000 }));
    await twoFrames();

    const first = lastSent(vscode, "getContextBreakdown");
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: first!.requestId as string,
        breakdown: BREAKDOWN,
      }),
    );
    await twoFrames();
    const card = document.querySelector(CARD) as HTMLElement;
    expect(card.querySelectorAll(".session-rail-context-segment")).toHaveLength(
      4,
    );
    // 卡里没有「最后更新／本轮结束后自动刷新」这类新鲜度尾行（场景 87）：百分比实时推、
    // 构成报告按轮取，写在一行里读起来自相矛盾。
    expect(screen.queryByTestId("session-rail-context-updated")).toBeNull();
    expect(card.textContent).not.toContain("最后更新");

    // 这一轮跑起来：卡里那份构成还在（生成中不重取）。
    act(() => sendCommand("startStreaming"));
    await twoFrames();
    expect(card.querySelectorAll(".session-rail-context-segment")).toHaveLength(
      4,
    );
    expect(screen.queryByTestId("session-rail-context-updated")).toBeNull();

    // 本轮结束 → 宿主再取一次，这次失败：手上那份**不清**，只当没刷新到。
    act(() => sendCommand("endStreaming"));
    await twoFrames();
    const retry = lastSent(vscode, "getContextBreakdown");
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: retry!.requestId as string,
        error: "No active session",
      }),
    );
    await twoFrames();
    expect(card.querySelectorAll(".session-rail-context-segment")).toHaveLength(
      4,
    );
    // 失败不是要用户处理的事：卡里不出现错误文案。
    expect(card.textContent).not.toContain("No active session");
  });

  /**
   * 场景 80：取数的理由是「这条会话进了屏」。真机上从侧栏切到一条正在跑的会话时，
   * 宿主一次 setInitialState 就带着 streaming 落地，中间没有任何空闲帧 —— 按「只在
   * 空闲取」判据，这张卡会整轮只剩单色条；而刚发起、恰好撞上「消息已到、流式未起」
   * 那一帧的会话又能立刻显示明细。同一个操作两种结果（2026-12-05 现场反馈）。
   */
  it("跑动中切到一条正在跑的会话也取一次，明细不必等这一轮结束（场景 80）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    // 这一轮先跑起来，之后才切会话：切过去的那一刻 isStreaming 一直是 true。
    act(() => sendCommand("startStreaming"));
    await twoFrames();
    const before = lastSent(vscode, "getContextBreakdown");
    expect(before).toBeTruthy();

    switchToSession("s2", ["s1", "s2"]);
    await twoFrames();

    // 换了一条会话就取，不看这一轮跑没跑：请求号变了才算真发了新的一次（没发时
    // 这里读到的是上面那条旧的）。
    const request = lastSent(vscode, "getContextBreakdown");
    expect(request!.requestId).not.toBe(before!.requestId);
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: request!.requestId as string,
        breakdown: BREAKDOWN,
      }),
    );
    await twoFrames();

    expect(
      document.querySelectorAll(".session-rail-context-segment"),
    ).toHaveLength(4);
  });

  /** 把手上这一笔构成请求答掉（不答就一直算「在飞」，见下面那条用例）。 */
  function answerBreakdown(vscode: { postMessage: unknown }) {
    const request = lastSent(vscode, "getContextBreakdown");
    act(() =>
      sendHostMessage({
        command: "contextBreakdownResponse",
        requestId: request!.requestId as string,
        breakdown: BREAKDOWN,
      }),
    );
  }

  it("同一条会话生成中不重取，本轮结束回到空闲才刷新（场景 80）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 14 }));
    await twoFrames();
    // 进屏那一次先答掉：它一直在飞的话，下面「空闲刷新」那一笔会被在飞去重挡下。
    answerBreakdown(vscode);
    await twoFrames();
    const before = breakdownCount(vscode);
    expect(before).toBe(1);

    // 这一轮跑起来：同一条会话不重取（这一轮的构成还没定下来）。
    act(() => sendCommand("startStreaming"));
    await twoFrames();
    expect(breakdownCount(vscode)).toBe(before);

    // 本轮结束回到空闲：换成新的那一份。
    act(() => sendCommand("endStreaming"));
    await twoFrames();
    expect(breakdownCount(vscode)).toBe(before + 1);
  });

  it("列收起再展开，这条会话重新进屏就再取一次（场景 80）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 14 }));
    await twoFrames();
    // 这一轮先跑起来再收起：重开时这条会话还在跑，没有空闲帧可等 —— 取数只能
    // 由「重新进屏」本身触发。
    act(() => sendCommand("startStreaming"));
    await twoFrames();
    const before = breakdownCount(vscode);
    expect(before).toBe(1);

    // 收起：列不在屏上，这一列不该再问。
    fireEvent.click(screen.getByTestId("rail-toggle-btn"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();
    expect(breakdownCount(vscode)).toBe(before);

    // 再展开：这条会话重新进屏，要再取一次。
    fireEvent.click(screen.getByTestId("rail-toggle-btn"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeTruthy();
    expect(breakdownCount(vscode)).toBe(before + 1);
  });

  it("从正在跑的会话切走只取一次：宿主两拍推送不算两轮（场景 80）", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 14 }));
    act(() => sendCommand("startStreaming"));
    await twoFrames();
    const before = breakdownCount(vscode);

    // 宿主切会话是两拍：先 panes（新会话已绑定，而 isStreaming 还是上一条会话的
    // true），后快照（带 isStreaming: false）。第一拍换会话要取一次。
    switchToSession("s2", ["s1", "s2"]);
    await twoFrames();
    expect(breakdownCount(vscode)).toBe(before + 1);

    // 第二拍把 idle 翻真不是「本轮结束」：那一笔还在飞，不再发第二笔。
    act(() =>
      sendCommand("setInitialState", {
        paneId: "pane-1",
        messages: [FIRST_USER_MESSAGE],
        session: sessionMeta("s2"),
        isStreaming: false,
      }),
    );
    await twoFrames();
    expect(breakdownCount(vscode)).toBe(before + 1);
  });
});

/**
 * 面板占宽之后列的去留（spec desktop-session-rail.md 场景 48/49）。
 *
 * 阈值本身由 sessionRail.test.tsx 的函数级用例穷举；这里在真布局里钉一件事：
 * 面板占宽使剩余行宽掉到 900 以下时**整列不渲染**（不是缩成一条窄栏），面板自己
 * 该多宽还是多宽；关掉面板后列自己回来。
 */
describe("对话信息栏 · 面板占宽到剩余不足 900 时整列让位", () => {
  it("列不渲染、面板保持自己的宽度，关掉面板后列自动回来", async () => {
    // 1000 的窗口：默认展开的侧栏（240）之后行宽约 760，列本来在屏上。
    await page.viewport(1000, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeTruthy();

    await openFilePanel();
    const row = document.querySelector(".chat-container") as Element;
    const panel = document.querySelector(PANEL) as Element;
    const room =
      Math.round(row.getBoundingClientRect().width) -
      Math.round(panel.getBoundingClientRect().width);
    // 先钉住这一屏真的落在「扣掉面板之后不到 900」：否则下面「没有了」是白拿的。
    expect(room).toBeGreaterThanOrEqual(0);
    expect(room).toBeLessThan(900);

    expect(document.querySelector(RAIL)).toBeNull();
    // 面板不被列压窄：它仍按行宽派生的宽度占位（下限 202）。
    expect(
      Math.round(panel.getBoundingClientRect().width),
    ).toBeGreaterThanOrEqual(202);

    // 关掉最后一个标签 —— 面板槽才会整块卸载。只点面板那颗开关是「折叠」：标签
    // 还留着，槽位仍以 display:none 挂载保活，一点宽度都不占（rail 的判据只看
    // `panelExpanded`，不看还剩几个 tab —— 见 ChatApp 的 sessionRailPanelOpen）。
    fireEvent.click(
      document.querySelector('[data-testid^="panel-tab-close-"]') as Element,
    );
    await twoFrames();
    const rail = document.querySelector(RAIL) as Element;
    expect(rail).toBeTruthy();
    expect(Math.round(rail.getBoundingClientRect().width)).toBe(
      SESSION_RAIL_WIDTH,
    );
  });
});

/**
 * 折叠面板 ≠ 关掉 tab（回归：同事反馈「这都全屏了，还是打不开信息栏」）。
 *
 * 折叠态槽位仍挂载（保活 preview guest / 终端 PTY），但 `display:none`、占宽 0。
 * rail 的判据只看 `panelExpanded`；早先它抄了槽位的**渲染条件**
 * （`panelExpanded || tabs.length > 0`），于是「展开过预览又折叠」的会话把面板的
 * 记忆宽度照样从行宽里扣掉：1920 最大化下行宽 1659 扣 995 只剩 664，判成放不下，
 * 屏幕上那 995 却一分没占 —— 列在该出的窗口里恒不出现，顶栏 ⓘ 一直说「窗口放不下，
 * 拉宽后显示」，要一直拉到行宽 1895（窗口约 2156）它才回来。
 */
describe("对话信息栏 · 折叠面板但保留 tab 时列照常显示", () => {
  it("折叠后槽位占宽归零、列回到行右缘；再展开又让位", async () => {
    // 1920 是钉住这条回归的形状：行宽 1659，自动 40/60 分栏的面板 995。
    await page.viewport(1920, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();
    const row = document.querySelector(".chat-container") as Element;
    const rowWidth = Math.round(row.getBoundingClientRect().width);

    await openFilePanel();
    const panelWidth = Math.round(
      (document.querySelector(PANEL) as Element).getBoundingClientRect().width,
    );
    // 面板真占宽时剩余不到 900 → 让位（这一半行为不能被改坏）
    expect(rowWidth - panelWidth).toBeLessThan(900);
    expect(document.querySelector(RAIL)).toBeNull();

    // 折叠：槽位仍在 DOM（保活）但 display:none、占宽 0，tab 还留着
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    await twoFrames();
    const slot = document.querySelector(PANEL) as HTMLElement;
    expect(slot).toBeTruthy();
    expect(getComputedStyle(slot).display).toBe("none");
    expect(Math.round(slot.getBoundingClientRect().width)).toBe(0);
    expect(
      document.querySelectorAll('[data-testid^="panel-tab-close-"]').length,
    ).toBe(1);

    // 行宽 ≥ 640 就够了（与那 995 的记忆宽度无关）：列必须回来
    expect(rowWidth).toBeGreaterThanOrEqual(640);
    const rail = document.querySelector(RAIL) as Element | null;
    expect(rail).toBeTruthy();
    const railRect = (rail as Element).getBoundingClientRect();
    expect(Math.round(railRect.width)).toBe(SESSION_RAIL_WIDTH);
    expect(
      Math.abs(railRect.right - row.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(1);
    // 顶栏那颗 ⓘ 也不再自称「窗口放不下」（悬停到真显示出来的那个气泡）
    expect(await railToggleTooltip()).toBe("隐藏对话信息栏");

    // 再展开：面板重新占宽，列照旧让位（剩余仍不到 900）
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    await twoFrames();
    const reopened = Math.round(
      (document.querySelector(PANEL) as Element).getBoundingClientRect().width,
    );
    expect(reopened).toBeGreaterThan(0);
    expect(rowWidth - reopened).toBeLessThan(900);
    expect(document.querySelector(RAIL)).toBeNull();
  });

  it("行宽不足 640 时折叠也仍让位（阈值没被放宽）", async () => {
    // 860 的窗口：侧栏 261 之后行宽 599 —— 离 640 有 41 的余量（阈值真被放宽也会红，
    // 不会因为差 1px 那种巧合而蒙对），同时还在「面板开得起来」的范围里：行宽 −
    // 面板最小 202 ≥ 正文最小 360，即 ≥ 562（窗口 823 以下点面板只会弹「空间不足」）。
    await page.viewport(860, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();
    const rowWidth = Math.round(
      (
        document.querySelector(".chat-container") as Element
      ).getBoundingClientRect().width,
    );
    // 先钉住这一屏真落在 640 以下，否则下面「没有了」是白拿的
    expect(rowWidth).toBeLessThan(640);
    expect(rowWidth).toBeGreaterThanOrEqual(562);
    // 面板关着、没有 tab：让位只能是 640 这条阈值做的
    expect(document.querySelector(PANEL)).toBeNull();
    expect(document.querySelector(RAIL)).toBeNull();

    // 真开一个 tab 再折叠：折叠态不占宽，但行宽本身就不够，列仍不该出现 ——
    // 「折叠后判据按关着算」这条修法不能顺手把 640 这条阈值也放宽了。
    await openFilePanel();
    expect(
      Math.round(
        (document.querySelector(PANEL) as Element).getBoundingClientRect()
          .width,
      ),
    ).toBeGreaterThan(0);
    expect(document.querySelector(RAIL)).toBeNull();

    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    await twoFrames();
    const slot = document.querySelector(PANEL) as HTMLElement;
    expect(slot).toBeTruthy();
    expect(getComputedStyle(slot).display).toBe("none");
    expect(document.querySelector(RAIL)).toBeNull();
  });
});
/**
 * 顶栏那颗 ⓘ 的 tooltip 文案：悬停之后读**真显示出来**的那个气泡。
 *
 * 气泡是常驻 DOM 的（隐藏态只靠 `opacity/visibility`），只读 `role="tooltip"` 的文本
 * 等于连「悬停会不会弹」一起放掉 —— 显示逻辑坏了也照样绿。
 */
async function railToggleTooltip() {
  const button = screen.getByTestId("rail-toggle-btn");
  await act(async () => {
    fireEvent.mouseEnter(button.closest(".tooltip-container") as HTMLElement);
  });
  await waitFor(() => {
    expect(document.querySelector(".tooltip-box.visible")).not.toBeNull();
  });
  return document.querySelector(".tooltip-box.visible")!.textContent;
}

/**
 * 预览全屏里的 ⓘ 说明（回归：tooltip 与屏幕相反）。
 *
 * 全屏收起这一列与行宽无关（`showSessionRail` 里的 `!previewFullscreen`），但
 * 「窗口放不下」那一档只看几何。2600 的窗口上列本来是与面板并存的：点全屏后
 * 列没了，tooltip 却说「隐藏对话信息栏」——照它点下去只是把偏好关掉，退出全屏
 * 也回不来。所以全屏要自成一档，且排在「窗口放不下」之前（spec 场景 7）。
 */
describe("对话信息栏 · 预览全屏里的 ⓘ 说明", () => {
  it("全屏说「预览全屏中」，退出全屏列回来、文案也回到「隐藏」", async () => {
    // 2600 的窗口：行宽 2339，自动 40/60 分栏的面板约 1403，剩 ≈ 936 ≥ 900 ——
    // 几何上这一列与面板并存，全屏里它不在屏只能是全屏那道闸做的。
    await page.viewport(2600, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    await openFilePanel();
    const row = document.querySelector(".chat-container") as Element;
    const rowWidth = Math.round(row.getBoundingClientRect().width);
    const panelWidth = Math.round(
      (document.querySelector(PANEL) as Element).getBoundingClientRect().width,
    );
    // 先钉住这一屏真落在「放得下」里，否则下面测不到全屏那一档的优先级
    expect(rowWidth - panelWidth).toBeGreaterThanOrEqual(900);
    expect(document.querySelector(RAIL)).toBeTruthy();
    expect(await railToggleTooltip()).toBe("隐藏对话信息栏");

    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();
    // 行宽一分没变，「窗口放不下」在这里是假话：必须说全屏这一档
    expect(await railToggleTooltip()).toBe("全屏中，退出全屏后显示");

    // 退出全屏：列自己回来（偏好没被动过），文案也回到「隐藏」
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeTruthy();
    expect(await railToggleTooltip()).toBe("隐藏对话信息栏");
  });

  it("行宽也不够时仍说「窗口放不下」：退出全屏同样回不来", async () => {
    // 1920 + 自动 40/60 分栏：行宽 1659、面板 995，剩 664 &lt; 900 —— 列本来就已让位。
    // 全屏这一档不能抢在几何前面说话：退出全屏并不改善行宽，「退出全屏后显示」在
    // 这里兑现不了，用户照着做只会看到屏幕没变（spec 场景 6/7，两档互斥）。
    await page.viewport(1920, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    await openFilePanel();
    const rowWidth = Math.round(
      (
        document.querySelector(".chat-container") as Element
      ).getBoundingClientRect().width,
    );
    const panelWidth = Math.round(
      (document.querySelector(PANEL) as Element).getBoundingClientRect().width,
    );
    expect(rowWidth - panelWidth).toBeLessThan(900);
    expect(document.querySelector(RAIL)).toBeNull();
    expect(await railToggleTooltip()).toBe("窗口放不下，拉宽后显示");

    // 进全屏：全屏与几何同时成立，说明仍指向几何（能兑现的那条）
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();
    expect(await railToggleTooltip()).toBe("窗口放不下，拉宽后显示");

    // 退出全屏：几何没变，列当然也不回来，说明不该改口
    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();
    expect(await railToggleTooltip()).toBe("窗口放不下，拉宽后显示");
  });

  it("全屏里不为列取数，退出全屏回来时重新取一次", async () => {
    // 取数闸与渲染闸同源：列不在屏上就没理由问宿主要构成（全屏这一档与行宽无关）。
    // 反过来，退出全屏＝这条会话重新进屏，那份报告要再取一次。
    await page.viewport(2600, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();
    await openFilePanel();
    expect(document.querySelector(RAIL)).toBeTruthy();
    const before = breakdownCount(vscode);
    expect(before).toBeGreaterThan(0);

    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();
    expect(breakdownCount(vscode)).toBe(before);

    fireEvent.click(screen.getByTestId("panel-fullscreen"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeTruthy();
    expect(breakdownCount(vscode)).toBe(before + 1);
  });
});
