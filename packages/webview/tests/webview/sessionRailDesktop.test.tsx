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

/**
 * 一轮改了 5 个文件的消息：改动条会出「还有 2 个文件」的展开入口。用于钉
 * 「展开是用户对**这一轮**做的选择」—— 行重建、搬家（当前轮 → 历史轮）都不该
 * 把它收回去。
 */
const firstTurnWithWrites: NonNullable<
  Parameters<typeof bootDesktopInSession>[0]
>["messages"] = [
  { id: "u1", role: "user", blocks: [{ type: "text", content: "改一下" }] },
  {
    id: "a1",
    role: "assistant",
    blocks: Array.from({ length: 5 }, (_, index) => ({
      type: "tool",
      id: `t${index}`,
      name: "Edit",
      stage: "end",
      success: true,
      data: { filePath: `src/file${index}.ts`, linesAdded: 1, linesRemoved: 0 },
    })),
  },
];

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
    // 以及它自己的取数三样都不该发生（spec desktop-session-rail.md 场景 51）。
    expect(document.querySelector(RAIL)).toBeNull();
    expect(screen.queryByTestId("rail-toggle-btn")).toBeNull();
    expect(
      sentCommands(vscode).some(
        (message) => message.command === "getMcpServers",
      ),
    ).toBe(false);

    // 发出第一条消息后，列按偏好（这个套件开着它）与行宽照常出现，不需要用户再点
    // 一次开关（场景 52）。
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
    // 关掉最后一个标签 —— 面板槽才会真的消失。只点面板那颗开关是「折叠」：标签
    // 还留着，面板仍按自己的宽度占位，剩余行宽一点没变。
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

  it("产出卡只列写出的文件，行尾是本会话写它的增删行数（场景 61–63）", async () => {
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

  it("后台任务就地停：走的是与右侧面板同一条宿主命令（场景 53–56）", async () => {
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
    // 命令已发出、回执未到：图标换转圈并禁用，同一时刻只有这一条（场景 54/56）。
    expect(stop.getAttribute("data-stopping")).toBe("true");
    expect(stop.getAttribute("aria-label")).toBe("正在停止任务");
    expect(stop.hasAttribute("disabled")).toBe(true);

    // 宿主回执到了就恢复可点的「停止」—— 状态以宿主为准，不在本地自己猜（场景 55）。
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
 * 环境卡在一个**起手就在工作树里**的会话上的三行（spec 场景 35/38）。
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

  it("文件夹给主仓、工作树另占一行、分支按工作树查", async () => {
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

    // 文件夹 = 起点（主仓），工作树 = 工作树末段，两行不同名
    expect(primaryOf("environment-row-directory")).toBe("wave-agent");
    expect(primaryOf("environment-row-worktree")).toBe("feat-rail");
    expect(primaryOf("environment-row-branch")).toBe("feat-rail");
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
    bootDesktopInSession({});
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
    // 卡里是紧凑写法（千分位留给 /context 浮层那份精确读数，场景 81）。
    expect(card()!.textContent).toContain("84K / 200K");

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
    expect(card()!.textContent).toContain("94K / 200K");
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

  it("压缩收尾推来 0 时卡留在原处换一行灰字，新用量落地就换回来（场景 44/87）", async () => {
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
    expect(card()!.textContent).toContain("36K / 200K");
    expect(screen.queryByTestId("session-rail-context-hint")).toBeNull();
  });

  it("卡头只留折叠箭头：收起只收正文，卡里没有第二个通往明细的入口（场景 83）", async () => {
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

    // 卡头不再挂「打开面板」那颗箭头：它落到的是输入框上方的浮层，与折叠箭头
    // 同族并排 —— 用户照着折叠去点就被浮层挡住（2026-12-01 现场反馈）。
    expect(card.querySelector(".session-rail-card-open")).toBeNull();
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

  it("列在屏上时另取一份构成报告，回包后卡里出现分段条与图例（场景 75/78）", async () => {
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

  it("构成报告取不到时退回单色条，不报错也不整卡消失（场景 77）", async () => {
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
    // （场景 44），也就无从断言报告画在哪儿。
    act(() =>
      sendCommand("contextUsage", {
        percent: 14,
        tokens: 28_000,
        window: 200_000,
      }),
    );
  }

  it("切换会话不串台：上一条的构成不画到这一条上，切回来它自己那份还在（场景 84）", async () => {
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

  it("这一轮刷新失败时保留手上那份报告，卡里也不出现错误文案（场景 85）", async () => {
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
    // 卡里没有「最后更新／本轮结束后自动刷新」这类新鲜度尾行（场景 86）：百分比实时推、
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
   * 场景 79：取数的理由是「这条会话进了屏」。真机上从侧栏切到一条正在跑的会话时，
   * 宿主一次 setInitialState 就带着 streaming 落地，中间没有任何空闲帧 —— 按「只在
   * 空闲取」判据，这张卡会整轮只剩单色条；而刚发起、恰好撞上「消息已到、流式未起」
   * 那一帧的会话又能立刻显示明细。同一个操作两种结果（2026-12-05 现场反馈）。
   */
  it("跑动中切到一条正在跑的会话也取一次，明细不必等这一轮结束（场景 79）", async () => {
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

  /** 这一端发出去几笔构成请求 —— 「会不会重复发」只能靠条数回答。 */
  function breakdownCount(vscode: { postMessage: unknown }) {
    return sentCommands(vscode).filter(
      (message) => message.command === "getContextBreakdown",
    ).length;
  }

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

  it("同一条会话生成中不重取，本轮结束回到空闲才刷新（场景 79）", async () => {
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

  it("列收起再展开，这条会话重新进屏就再取一次（场景 79）", async () => {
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

  it("从正在跑的会话切走只取一次：宿主两拍推送不算两轮（场景 79）", async () => {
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
 * 对话流里「本轮的改动条」的接线（spec desktop/desktop-session-rail.md
 * 「对话流本轮的改动条」）。
 *
 * 改动条读的是**这一轮写文件工具调用的结果**（不是 git 的工作区差异），所以
 * 数据从消息注入就是真机那条路。点一行文件打开的是右侧**差异面板**并聚焦那个
 * 文件（spec 场景 30）—— 与在面板的文件树里点同一个文件同一条落点，不是把文件
 * 全文塞进文件面板；插件端没有面板机制，才走 openFile。
 */
describe("对话流本轮的改动条 · 点一行打开差异面板", () => {
  it("打开差异面板并展开改动条点的那一个文件", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    const workdir = "/Users/dev/projects/wave-agent";
    bootDesktopInSession({
      workdir,
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "把入口改一下" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: {
                filePath: "src/main.ts",
                linesAdded: 3,
                linesRemoved: 1,
              },
            },
          ],
        },
      ],
    });
    await twoFrames();

    // 改动条挂在最后一条助手消息下面（不是吸在输入框上方的那条常驻条）。
    const bar = screen.getByTestId("turn-changes");
    expect(bar).toHaveTextContent("main.ts");
    expect(bar).toHaveTextContent("+3");
    expect(bar).toHaveTextContent("−1");

    fireEvent.click(screen.getByTestId("turn-changes-row"));
    await twoFrames();

    // 桌面端这一行打开的是**差异面板**并聚焦那个文件（spec 场景 30），不是把
    // 文件全文塞进文件面板 —— 所以一个 openFile 都不该发出去，面板倒是要问一次
    // 工作区差异。
    expect(lastSent(vscode, "openFile")).toBeUndefined();
    const diffRequest = lastSent(vscode, "desktopGetWorkspaceDiff");
    expect(diffRequest).toBeTruthy();

    // 焦点落在改动条点的那一行上：同一份结果里另一个文件不展开，它展开。
    act(() =>
      sendCommand("desktopWorkspaceDiff", {
        requestId: diffRequest?.requestId,
        result: {
          kind: "ok",
          files: [
            {
              path: "src/main.ts",
              status: "modified",
              additions: 3,
              deletions: 1,
              hunks: "@@ -1 +1 @@\n-a\n+b",
              truncated: false,
              binary: false,
            },
            {
              path: "src/other.ts",
              status: "modified",
              additions: 1,
              deletions: 1,
              hunks: "@@ -1 +1 @@\n-a\n+b",
              truncated: false,
              binary: false,
            },
          ],
        },
      }),
    );
    await twoFrames();

    const blocks = [
      ...document.querySelectorAll('[data-testid="diff-file-modified"]'),
    ];
    const expandedOf = (name: string) =>
      blocks
        .find((el) => el.textContent?.includes(name))
        ?.querySelector(".diff-file-header")
        ?.getAttribute("aria-expanded");
    expect(expandedOf("main.ts")).toBe("true");
    expect(expandedOf("other.ts")).toBe("false");
  });

  it("这一轮还在生成时整条不出现，本轮结束之后才出条", async () => {
    await page.viewport(1280, 900);
    renderDesktopApp();
    // 宿主说这一轮还在跑（模型正写着、工具刚落了几个）：条是这一轮的结果汇总，
    // 此刻不画 —— 否则每完成一次写文件它就多一行、高度一路跳，正在读的内容被顶
    // 来顶去（spec「时机」）。
    bootDesktopInSession({
      workdir: "/work/a",
      isStreaming: true,
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "改一下" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: {
                filePath: "src/main.ts",
                linesAdded: 3,
                linesRemoved: 1,
              },
            },
          ],
        },
      ],
    });
    await twoFrames();
    expect(screen.queryByTestId("turn-changes")).toBeNull();

    // 本轮结束（宿主推 isStreaming = false）：按这一轮已经完成的写调用出条。
    act(() => sendCommand("endStreaming"));
    await twoFrames();
    const bar = screen.getByTestId("turn-changes");
    expect(bar).toHaveTextContent("main.ts");
    expect(bar).toHaveTextContent("+3");
    expect(bar).toHaveTextContent("−1");
  });

  it("历史轮的条留在自己那一轮里，本轮的条自成列表最后一行", async () => {
    await page.viewport(1280, 900);
    renderDesktopApp();
    bootDesktopInSession({
      workdir: "/work/a",
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "第一问" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: { filePath: "src/old.ts", linesAdded: 1, linesRemoved: 1 },
            },
          ],
        },
        {
          id: "a2",
          role: "assistant",
          blocks: [{ type: "text", content: "改好了" }],
        },
        {
          id: "u2",
          role: "user",
          blocks: [{ type: "text", content: "第二问" }],
        },
        {
          id: "a3",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t2",
              name: "Write",
              stage: "end",
              success: true,
              data: {
                filePath: "src/new.ts",
                linesAdded: 4,
                linesRemoved: 0,
                type: "create",
              },
            },
          ],
        },
      ],
    });
    await twoFrames();

    const bars = [...document.querySelectorAll('[data-testid="turn-changes"]')];
    expect(bars).toHaveLength(2);
    // 历史轮（第一轮）的条仍挂在**那一轮最后一条助手消息**（a2）的虚拟行里 ——
    // 它跟着那一轮的消息一起滚。
    expect(
      bars[0].closest(".virtual-row")?.getAttribute("data-measured-message-id"),
    ).toBe("a2");
    // 本轮（第二轮）的条不挂 a3 的行，而是自成一行排在列表最末（spec 场景 34）：
    // 本轮之后出现的行（压缩提示、摘要块）不会再被它顶到下面。
    const rows = [...document.querySelectorAll(".virtual-row")];
    const rowIndex = (el: Element | null | undefined) =>
      el ? rows.indexOf(el.closest(".virtual-row") as Element) : -1;
    const tailRow = bars[1].closest(".virtual-row");
    expect(tailRow?.getAttribute("data-measured-message-id")).toBeNull();
    expect(
      tailRow?.querySelector('[data-testid="turn-changes-tail"]'),
    ).not.toBeNull();
    expect(rowIndex(bars[1])).toBe(rows.length - 1);
    expect(rowIndex(bars[1])).toBeGreaterThan(
      rowIndex(document.querySelector('[data-measured-message-id="a3"]')),
    );
    expect(bars[0]).toHaveTextContent("old.ts");
    expect(bars[1]).toHaveTextContent("new.ts");
  });

  it("展开之后新的助手消息进来，改动条不会自己收起", async () => {
    await page.viewport(1280, 900);
    renderDesktopApp();
    bootDesktopInSession({ workdir: "/work/a", messages: firstTurnWithWrites });
    await twoFrames();

    const more = () => screen.getByTestId("turn-changes-more");
    fireEvent.click(more());
    expect(more()).toHaveAttribute("aria-expanded", "true");

    // 这一轮里接着来一条助手消息。改动条那一行会被重建（虚拟行不保证复用），但
    // 「展开」是用户对**这一轮**做的选择，不能跟着那一行 DOM 一起丢 —— 用户报的
    // 就是「手动展开之后，新的助手消息一进来它又自动合并了」。
    sendCommand("appendMessage", {
      message: {
        id: "a2",
        role: "assistant",
        blocks: [{ type: "text", content: "继续" }],
      },
    });
    await twoFrames();

    expect(more()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("turn-changes-row")).toHaveLength(5);
    // 仍然是列表末尾那条「本轮的条」，没有多出一条。
    expect(
      document.querySelectorAll('[data-testid="turn-changes"]'),
    ).toHaveLength(1);
  });

  it("进入下一轮后，上一轮的条还是展开着的", async () => {
    await page.viewport(1280, 900);
    renderDesktopApp();
    bootDesktopInSession({ workdir: "/work/a", messages: firstTurnWithWrites });
    await twoFrames();
    fireEvent.click(screen.getByTestId("turn-changes-more"));

    // 新一轮开始：上一轮的条从「列表末尾那一行」挪进上一轮轮尾消息的行里，换了
    // 挂载位置。展开态按**轮**记（轮首用户消息 id），挪位置不该把它收回去。
    sendCommand("appendMessage", {
      message: {
        id: "u2",
        role: "user",
        blocks: [{ type: "text", content: "再改" }],
      },
    });
    sendCommand("appendMessage", {
      message: {
        id: "a2",
        role: "assistant",
        blocks: [{ type: "text", content: "好的" }],
      },
    });
    await twoFrames();

    const bar = screen.getByTestId("turn-changes");
    expect(
      bar.closest(".virtual-row")?.getAttribute("data-measured-message-id"),
    ).toBe("a1");
    expect(within(bar).getByTestId("turn-changes-more")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(bar).getAllByTestId("turn-changes-row")).toHaveLength(5);
  });

  it("用户刚发出下一条消息、模型还没回时，改动条已经挂回上一轮的轮尾行", async () => {
    await page.viewport(1280, 900);
    renderDesktopApp();
    bootDesktopInSession({ workdir: "/work/a", messages: firstTurnWithWrites });
    await twoFrames();

    // 只追加用户消息，一条助手消息都还没有。这一刻新一轮就是「当前轮」（它没有
    // 改动 ⇒ 不出条），上一轮的条必须已经挂回它自己的轮尾行 —— 还留在「列表末尾
    // 那一行」的话，它会排到这条新消息**下面**，等模型第一段回复到达又跳上去，
    // 用户看到的就是「用户消息先在改动卡片上面、不到一秒又到了下面」。
    sendCommand("appendMessage", {
      message: {
        id: "u2",
        role: "user",
        blocks: [{ type: "text", content: "再改" }],
      },
    });
    await twoFrames();

    const bar = screen.getByTestId("turn-changes");
    expect(
      bar.closest(".virtual-row")?.getAttribute("data-measured-message-id"),
    ).toBe("a1");
    expect(bar.closest('[data-testid="turn-changes-tail"]')).toBeNull();

    // 位置也确实在这条新消息之上：条那一行排在用户消息那一行之前。
    const rows = [...document.querySelectorAll(".virtual-row")];
    const barRow = bar.closest(".virtual-row") as Element;
    const userRow = document.querySelector('[data-measured-message-id="u2"]');
    expect(rows.indexOf(barRow)).toBeLessThan(rows.indexOf(userRow as Element));
  });

  it("聚焦视图收起态：本轮的条自成列表最后一行（不并进折叠卡）", async () => {
    // 聚焦视图把这一轮的工具活动收成一行卡头；这一轮没有轮尾答复，整轮进卡。
    await page.viewport(1280, 900);
    renderDesktopApp();
    bootDesktopInSession({
      workdir: "/work/a",
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "改一下" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: { filePath: "src/main.ts", linesAdded: 2, linesRemoved: 1 },
            },
          ],
        },
      ],
    });
    act(() => {
      sendCommand("configurationResponse", {
        configurationData: { viewMode: "focus" },
      });
    });
    await twoFrames();

    const bar = screen.getByTestId("turn-changes");
    const row = bar.closest(".virtual-row");
    const rows = [...document.querySelectorAll(".virtual-row")];
    // 条不并进折叠卡：它是列表独立的最后一行，排在卡头那一行之后（spec 场景 34）。
    // 卡头行不是某一条消息的行，条这一行也不是 —— 两者靠行序区分。
    expect(row?.querySelector('[data-testid="focus-fold"]')).toBeNull();
    expect(row?.getAttribute("data-measured-message-id")).toBeNull();
    expect(rows.indexOf(row as Element)).toBe(rows.length - 1);
    const foldRow = document
      .querySelector('[data-testid="focus-fold"]')
      ?.closest(".virtual-row");
    expect(rows.indexOf(foldRow as Element)).toBeLessThan(
      rows.indexOf(row as Element),
    );
  });

  it("压缩进行中：本轮的条排在「正在压缩对话」这一行之下", async () => {
    await page.viewport(1280, 900);
    renderDesktopApp();
    bootDesktopInSession({
      workdir: "/work/a",
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "改一下" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: { filePath: "src/main.ts", linesAdded: 2, linesRemoved: 1 },
            },
          ],
        },
      ],
    });
    sendCommand("compactionStateChange", { isCompacting: true });
    await twoFrames();

    const hint = screen.getByTestId("compaction-hint");
    const bar = screen.getByTestId("turn-changes");
    const rows = [...document.querySelectorAll(".virtual-row")];
    const rowIndex = (el: Element) =>
      rows.indexOf(el.closest(".virtual-row") as Element);
    // 压缩提示是「这一轮还在继续」的那一行：条退到它下面当最后一行，卡片不再
    // 夹在轮尾正文与提示之间（夹在中间时卡片占住的那段高度没有竖线，视觉上
    // 时间线在卡片处断开）。
    expect(rowIndex(hint)).toBe(rows.length - 2);
    expect(rowIndex(bar)).toBe(rows.length - 1);
  });

  it("本轮里工作区外的文件：整行只作记录，悬停说原因，点下去不发请求", async () => {
    // 这一轮的条走的是**列表末尾那一行**（tailTurnChanges），与历史轮的条是
    // 两个渲染点。根目录集合必须两处都传 —— 只传给历史轮那处，本轮的条就仍
    // 把临时目录的文件当可点的行：点下去面板收到一个 git 树里没有的路径，
    // 看着像「点了没反应」。
    await page.viewport(1280, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({
      workdir: "/work/a",
      messages: [
        {
          id: "u1",
          role: "user",
          blocks: [{ type: "text", content: "改一下" }],
        },
        {
          id: "a1",
          role: "assistant",
          blocks: [
            {
              type: "tool",
              id: "t1",
              name: "Edit",
              stage: "end",
              success: true,
              data: { filePath: "src/main.ts", linesAdded: 2, linesRemoved: 1 },
            },
            {
              type: "tool",
              id: "t2",
              name: "Write",
              stage: "end",
              success: true,
              data: {
                filePath: "/tmp/scratch/pairs1.json",
                linesAdded: 4,
                linesRemoved: 0,
                type: "create",
              },
            },
          ],
        },
      ],
    });
    await twoFrames();

    const bar = screen.getByTestId("turn-changes");
    // 本轮的条在列表末尾那一行里（不是挂在 a1 的行里）。
    expect(bar.closest('[data-testid="turn-changes-tail"]')).not.toBeNull();

    const rowOf = (name: string) =>
      [...bar.querySelectorAll('[data-testid="turn-changes-row"]')].find((el) =>
        el.textContent?.includes(name),
      ) as HTMLElement;
    // 根内的照旧可点，根外那行渲染成静态 div（不给 hover 面、不进 Tab 序列）。
    expect(rowOf("main.ts").tagName).toBe("BUTTON");
    const outside = rowOf("pairs1.json");
    expect(outside.tagName).toBe("DIV");
    expect(outside).toHaveAttribute("data-outside");
    // 原因挂在悬停气泡上（不用原生 title：那浮层晚一秒才出、截图拍不到）。
    // 气泡走 portal 挂在 body 上（卡片是 overflow: hidden、虚拟列表又带 transform），
    // 所以在整张文档里找，不在条里面找 —— 按行自己的 describedby 认，别按 role 找
    // （页面上还有别的气泡：信息栏那几张卡都是有说明的）。
    const describedBy = outside.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const tooltip = document.getElementById(
      describedBy as string,
    ) as HTMLElement;
    expect(tooltip).toHaveTextContent(
      "这个文件不在本会话的目录内，无法在这里打开。",
    );
    fireEvent.mouseEnter(outside.parentElement as HTMLElement);
    expect(tooltip.className).toContain("visible");
    fireEvent.mouseLeave(outside.parentElement as HTMLElement);

    // 点它什么都不发：既不开差异面板要工作区差异，也不开文件。
    fireEvent.click(outside);
    await twoFrames();
    expect(lastSent(vscode, "desktopGetWorkspaceDiff")).toBeUndefined();
    expect(lastSent(vscode, "openFile")).toBeUndefined();
  });
});

/**
 * 面板占宽之后列的去留（spec desktop-session-rail.md 场景 46/47）。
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

    // 关掉最后一个标签 —— 面板槽才会真的消失。只点面板那颗开关是「折叠」：标签
    // 还留着，面板仍按自己的宽度占位，剩余行宽一点没变。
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
 * 环境卡「附加目录」的接线（spec desktop-session-rail.md 场景 66–72）。
 *
 * 卡里那一行只画**宿主推来的**列表，所以这一组钉的是接线本身：推了才出行、
 * 点「+」不多出行（行只在宿主回推之后出现）、命令带上了这个分屏的 paneId，
 * 以及别的会话推来的列表不会被画到当前会话上。
 */
describe("对话信息栏 · 附加目录的接线", () => {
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

  /** 把分屏绑到一条会话上（`boundSessionId` 是「+」与列表归属的唯一依据）。 */
  const bindPane = (sessionId: string) => {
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
        messages: [FIRST_USER_MESSAGE],
        paneId: "pane-1",
      }),
    );
  };

  it("宿主推来列表才画行；点「+」只发命令，界面不多行", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktopInSession({});
    bindPane("s1");
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 还没推过列表：一行都没有，但「+」在（这个分屏有会话）。
    expect(screen.queryByTestId("environment-row-extra-folder-0")).toBeNull();
    const addButton = screen.getByTestId("environment-add-directory");

    act(() =>
      sendHostMessage({
        command: "desktopAdditionalDirectories",
        paneId: "pane-1",
        sessionId: "s1",
        directories: ["/home/dev/notes", "/home/dev/datasets"],
      }),
    );
    await twoFrames();

    expect(primaryOf("environment-row-extra-folder-0")).toBe("notes");
    expect(primaryOf("environment-row-extra-folder-1")).toBe("datasets");

    // 点「+」：只发一条命令，且带上本分屏的 paneId（宿主据此找到这个会话）。
    fireEvent.click(addButton);
    await twoFrames();
    const sent = lastSent(vscode, "desktopAddAdditionalDirectory");
    expect(sent).toBeTruthy();
    expect(sent?.paneId).toBe("pane-1");
    // 点完照旧两行 —— 界面不乐观造行，等宿主把新列表推回来。
    expect(screen.queryByTestId("environment-row-extra-folder-2")).toBeNull();
  });

  it("别的会话推来的列表不画到当前会话上（按 sessionId 归属）", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    bindPane("s1");
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    act(() =>
      sendHostMessage({
        command: "desktopAdditionalDirectories",
        paneId: "pane-1",
        sessionId: "s0",
        directories: ["/home/dev/stale"],
      }),
    );
    await twoFrames();

    // 晚到的旧会话列表（比如切会话途中发出的那次取数）：一行都不画。
    expect(screen.queryByTestId("environment-row-extra-folder-0")).toBeNull();
  });

  it("远端（SSH）会话：附加目录照列，但没有「+」", async () => {
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktopInSession({});
    const sshHost = "ssh:dev-box";
    // 远端会话：分屏主机是那台 SSH 主机，宿主把它的 kind 一起下发（判据只认
    // hostOptions[].kind，渲染端不去解析 host 字符串）。
    act(() =>
      sendHostMessage(
        fixtures.desktopWorkdirState({
          workdir: "/srv/app",
          host: sshHost,
          hosts: ["local", sshHost],
          hostOptions: [
            { id: "local", label: "本地", kind: "local" },
            { id: sshHost, label: "dev-box", kind: "ssh" },
          ],
        }),
      ),
    );
    act(() =>
      sendHostMessage(
        fixtures.desktopPanes({
          panes: [
            {
              paneId: "pane-1",
              sessionId: "s1",
              row: 0,
              host: sshHost,
              width: 1,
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
      sendHostMessage({
        command: "desktopAdditionalDirectories",
        paneId: "pane-1",
        sessionId: "s1",
        directories: ["/srv/shared"],
      }),
    );
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 列表照画（远端会话的附加目录仍然是「这个会话能碰哪些目录」），但系统目录
    // 选择器只选得了本机目录，所以这颗「+」不给。
    expect(primaryOf("environment-row-extra-folder-0")).toBe("shared");
    expect(screen.queryByTestId("environment-add-directory")).toBeNull();
  });
});
/**
 * 改动条在聚焦视图里的左缘（用户报「改动卡片左边的缩进没有了，跟其他的消息
 * 对不齐」）。
 *
 * 聚焦视图把**卡外**那一行的左内衬收掉了（消息贴到最左、节点不画），但展开的
 * 折叠卡里那些活动行仍是普通视图那一套 —— 节点与竖线留在它们左边，那 20px 的
 * 内衬照旧。改动条一律贴左的话，跟在卡内活动行下面时就比上面那一行少缩进一截。
 * 判据写在 tail 行的 `data-fold-indent` 上（上一行是不是卡内活动行），CSS 按它
 * 让出时间线那一栏；跟在卡头或卡外轮尾答复下面的条仍然贴左 —— 那两者本身就在
 * 最左。
 */
describe("改动条 · 聚焦视图里的左内衬", () => {
  type SessionMessages = NonNullable<
    Parameters<typeof bootDesktopInSession>[0]
  >["messages"];

  const toolTurn: SessionMessages = [
    { id: "u1", role: "user", blocks: [{ type: "text", content: "改一下" }] },
    {
      id: "a1",
      role: "assistant",
      blocks: [
        {
          type: "tool",
          id: "t1",
          name: "Edit",
          stage: "end",
          success: true,
          data: { filePath: "src/a.ts", linesAdded: 2, linesRemoved: 1 },
        },
      ],
    },
  ];

  /** 同样的工具调用，轮尾再多一条纯答复：它会留在卡外（spec 场景 2）。 */
  const toolTurnWithReply: SessionMessages = [
    ...toolTurn,
    {
      id: "a2",
      role: "assistant",
      blocks: [{ type: "text", content: "改好了" }],
    },
  ];

  const bar = () => screen.getByTestId("turn-changes");
  const tailRow = () => bar().closest('[data-testid="turn-changes-tail"]');
  const indentOfBar = () => getComputedStyle(bar()).marginLeft;

  async function openFocusTurn(messages: SessionMessages) {
    renderDesktopApp();
    bootDesktopInSession({ workdir: "/work/a", messages });
    // 聚焦视图的默认值来自 settings.json 的 `viewMode`（2026-12-01 从
    // localStorage 升格）：桌面端由宿主随 `configurationResponse` 下发。
    act(() => {
      sendCommand("configurationResponse", {
        configurationData: { viewMode: "focus" },
      });
    });
    await twoFrames();
  }

  it("卡收起时贴着最左", async () => {
    await openFocusTurn(toolTurn);

    expect(tailRow()).not.toHaveAttribute("data-fold-indent");
    expect(indentOfBar()).toBe("0px");
  });

  it("卡展开、条紧跟在卡内活动行下面：让出时间线那一栏", async () => {
    await openFocusTurn(toolTurn);

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await twoFrames();

    expect(tailRow()).toHaveAttribute("data-fold-indent");
    expect(indentOfBar()).toBe("20px");
  });

  it("卡展开、但轮尾答复留在卡外：条跟着答复贴左", async () => {
    await openFocusTurn(toolTurnWithReply);

    fireEvent.click(screen.getByTestId("focus-fold-head"));
    await twoFrames();

    // 卡内活动行排在答复之前，答复那行才是改动条上面那一行 —— 它没有内衬，
    // 条也就跟着贴左，两行左缘落在同一条线上。
    expect(tailRow()).not.toHaveAttribute("data-fold-indent");
    expect(indentOfBar()).toBe("0px");
  });
});
