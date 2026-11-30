import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { act, fireEvent, screen, sendCommand, waitFor } from "./test-utils";
import {
  bootDesktop,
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
 * 阈值边界（640 / 842）由 sessionRail.test.tsx 的函数级用例穷举。
 */
const RAIL = '[data-testid="session-rail"]';
const PANEL = '[data-testid="desktop-panel-slot"]';

beforeEach(() => {
  window.localStorage.clear();
  // 偏好默认收起（spec 场景 18：这批卡片先关着跑，成熟后再评估默认值），这几条
  // 钉的是列本身的落位，所以先把它打开。
  window.localStorage.setItem("wave.chat.sessionRailShown", "1");
});

afterEach(() => {
  window.localStorage.clear();
  resetHostTier();
  resetPanelState();
});

/** 打开一个空的文件面板：面板槽随之展开并占宽。 */
async function openFilePanel() {
  fireEvent.click(screen.getByTestId("panel-toggle-btn"));
  fireEvent.click(screen.getByTestId("panel-empty-item-file"));
  await twoFrames();
}

describe("对话信息栏 · 桌面端落位", () => {
  it("面板关着时贴在行右缘，宽 280", async () => {
    renderDesktopApp();
    bootDesktop({});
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
    // 面板优先：面板按自己占的宽度算（自动铺宽时是行宽的 60%），列要的是扣掉
    // 面板之后剩下的 640 —— 行宽 1539 时面板 923，只剩 616，列会收起。所以这里
    // 把窗口拉到「0.4 × 行宽 ≥ 640」以上：2100 的窗口行宽约 1839、面板约 1103。
    await page.viewport(2100, 900);
    renderDesktopApp();
    bootDesktop({});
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
    bootDesktop({});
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
    // 关 = 回到默认态，键被清掉而不是留一个 "0"
    expect(
      window.localStorage.getItem("wave.chat.sessionRailShown"),
    ).toBeNull();

    // 手动收起改的是偏好：关掉面板也不会自己弹回来（场景 5）
    fireEvent.click(screen.getByTestId("panel-toggle-btn"));
    await twoFrames();
    expect(document.querySelector(RAIL)).toBeNull();

    // 再点同一颗就回来了：偏好写回 "1"，列重新出现（这一刻放得下）
    fireEvent.click(screen.getByTestId("rail-toggle-btn"));
    await twoFrames();
    expect(window.localStorage.getItem("wave.chat.sessionRailShown")).toBe("1");
    expect(document.querySelector(RAIL)).toBeTruthy();
  });
});

/**
 * 九张卡的装配（spec desktop-session-rail.md「列里首批承载的卡片」）。
 *
 * 卡的内部样式与判空在各自的单测里钉；这里钉的是**接线**：ChatApp 把这一轮的
 * 状态摆进列里之后，九张卡是不是真的各就各位。数据一律从既有消息注入 —— 与真机
 * 同一条路（configuredModels / updateTasks / updateBackgroundTasks /
 * mcpServersResponse / contextUsage，外加两条桌面 RPC 的回包）。
 */
describe("对话信息栏 · 九张卡在真桌面布局里", () => {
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
    "settings",
    "progress",
    "backgroundTasks",
    "changes",
    "outputs",
    "context",
    "usage",
    "connectors",
  ];

  it("九类数据都有时九张卡都画出来，顺序就是装配顺序", async () => {
    const { vscode } = renderDesktopApp();
    bootDesktop({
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
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 两条桌面 RPC：列显示时各问一次，这里按真机的回包路径答应。两处细节：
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
    await expect
      .poll(
        async () => {
          for (const requestId of pendingOf("desktopGetWorkspaceDiff")) {
            act(() =>
              sendCommand("desktopWorkspaceDiff", {
                requestId,
                result: {
                  kind: "ok",
                  files: [
                    {
                      path: "src/main.ts",
                      status: "modified",
                      additions: 3,
                      deletions: 1,
                    },
                  ],
                },
              }),
            );
          }
          await twoFrames();
          return Boolean(
            document.querySelector('[data-testid="session-rail-card-changes"]'),
          );
        },
        { timeout: 4000 },
      )
      .toBe(true);
    await expect
      .poll(
        async () => {
          for (const requestId of pendingOf("desktopGetSessionUsage")) {
            act(() =>
              sendCommand("desktopSessionUsage", {
                requestId,
                usage: {
                  startedAt: Date.now() - 60_000,
                  context: { tokens: 12_000, window: 200_000, percent: 6 },
                  tokens: {
                    prompt: 9_000,
                    completion: 1_200,
                    cacheRead: 3_000,
                    cacheCreation: 0,
                  },
                },
              }),
            );
          }
          await twoFrames();
          return Boolean(
            document.querySelector('[data-testid="session-rail-card-usage"]'),
          );
        },
        { timeout: 4000 },
      )
      .toBe(true);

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

  it("偏好默认关闭：数据齐全也不出列、也不为它取数", async () => {
    window.localStorage.clear();
    const { vscode } = renderDesktopApp();
    bootDesktop({ workdir: "/Users/dev/projects/wave-agent" });
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    expect(document.querySelector(RAIL)).toBeNull();
    // 列收起时不该有 RPC 往返（spec 场景 18：默认关着，跑成熟再改默认值）
    expect(lastSent(vscode, "desktopGetSessionUsage")).toBeUndefined();
    expect(lastSent(vscode, "desktopGetWorkspaceDiff")).toBeUndefined();
  });

  it("卡上的「⋯」能隐藏并恢复：列注入的动作真的接到了这张卡", async () => {
    // 包装卡（<EnvironmentCard id="environment">）自身带一层壳，列注入的三个动作
    // 要透传到它内部那个 SessionRailCard 才生效 —— 这条钉住那层透传，否则「⋯」
    // 永远不出现、排序/隐藏是一套死代码。
    renderDesktopApp();
    bootDesktop({ workdir: "/Users/dev/projects/wave-agent" });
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
    bootDesktop({});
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
 * 它一路放行，跟着 pane 各发一次：切一次会话宿主收到两轮 git 读取、两条用量 RPC、
 * 两次 getMcpServers，而画出来的列只有一份。
 */
describe("对话信息栏 · 取数只由画出这一列的实例发起", () => {
  it("分屏常驻时三条取数各只发一次，root 实例一条都不发", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktop({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 先钉住列真在屏上：否则「只取一次」是拿「什么都没画」换来的。
    expect(document.querySelector(RAIL)).toBeTruthy();

    const of = (command: string) =>
      sentCommands(vscode).filter((message) => message.command === command);
    // 实例身份的唯一口径就是 paneId：root 发的消息不带它，pane 发的都带。
    const fromRoot = (command: string) =>
      of(command).filter((message) => message.paneId === undefined);
    expect(fromRoot("desktopGetSessionUsage")).toEqual([]);
    expect(fromRoot("desktopGetWorkspaceDiff")).toEqual([]);
    // getMcpServers 本身不带 paneId（窗口级命令），只能按条数钉。
    expect(of("getMcpServers")).toHaveLength(1);
    expect(of("desktopGetSessionUsage")).toHaveLength(1);
    expect(of("desktopGetWorkspaceDiff")).toHaveLength(1);
  });
});

/**
 * 改动统计只在**停下那一刻**重取，不跟「开始生成」一起推。
 *
 * `desktopGetWorkspaceDiff` 的代价落在 git 进程数上：一次 11–13 个，本仓实测
 * 1.3–1.4s。原先 `isStreaming` 在请求 key 里，于是「开始生成」也要再取一次 ——
 * 那一帧拿到的还是上一轮留下的清单，白跑一遍 git，还把宿主侧那份短 TTL 记忆顶成
 * 半路的值。所以只认「停下」这个边沿。
 */
describe("对话信息栏 · 改动统计只跟「停下」重取", () => {
  it("开始生成不重取，停下才重取", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    bootDesktop({});
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    const diffs = () =>
      sentCommands(vscode).filter(
        (message) => message.command === "desktopGetWorkspaceDiff",
      );
    // 先钉住列真在屏上：否则「只取一次」是空集上的假绿。
    expect(document.querySelector(RAIL)).toBeTruthy();
    expect(diffs()).toHaveLength(1);

    act(() => sendCommand("startStreaming"));
    await twoFrames();
    expect(diffs()).toHaveLength(1);

    act(() => sendCommand("endStreaming"));
    await twoFrames();
    expect(diffs()).toHaveLength(2);
  });
});

/**
 * 「改动」卡的行带的是 git diff 的**相对仓库根**路径，而宿主的 `openFile` 是按
 * 自己的进程 cwd 去 stat 文件的 —— 原样交过去只会读到 app 自己的安装目录（或另一
 * 个仓库）里的同名路径，回包 `missing`，刚点开的文件就被面板判成「文件已不存
 * 在」。工作树会话里这条路径必然不在进程 cwd 下，所以点一个挂一个。
 */
describe("对话信息栏 · 改动卡点文件：相对路径先补成绝对路径", () => {
  it("交给宿主的 openFile 落在会话工作根下", async () => {
    await page.viewport(2100, 900);
    const { vscode } = renderDesktopApp();
    const workdir = "/Users/dev/projects/wave-agent";
    bootDesktop({ workdir });
    act(() => sendCommand("contextUsage", { percent: 42 }));
    await twoFrames();

    // 按真机路径答应「列要的那次 diff」：requestId 从已发出的请求里取，别自己
    // 造一个（同一帧可能有 root 与 pane 两个实例，答错一个就当没答）。
    const pendingDiffIds = () =>
      [
        ...new Set(
          sentCommands(vscode)
            .filter((message) => message.command === "desktopGetWorkspaceDiff")
            .map((message) => message.requestId),
        ),
      ].filter((requestId) => requestId !== undefined);
    await waitFor(() => {
      for (const requestId of pendingDiffIds()) {
        act(() =>
          sendCommand("desktopWorkspaceDiff", {
            requestId,
            result: {
              kind: "ok",
              files: [
                {
                  path: "src/main.ts",
                  status: "modified",
                  additions: 3,
                  deletions: 1,
                },
              ],
            },
          }),
        );
      }
      expect(screen.getByText("main.ts")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("main.ts"));
    await twoFrames();

    // 相对路径原样发出去 = 宿主拿它的进程 cwd 去 stat（bug）；补成工作根下的
    // 绝对路径才是会话真正指向的那个文件。
    expect(lastSent(vscode, "openFile")?.path).toBe(`${workdir}/src/main.ts`);
  });
});
