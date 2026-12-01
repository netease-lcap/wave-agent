import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  act,
  fireEvent,
  screen,
  sendCommand,
  sendHostMessage,
  waitFor,
  within,
} from "./test-utils";
import {
  bootDesktopInSession,
  renderDesktopApp,
  resetHostTier,
  resetPanelState,
  sentCommands,
  twoFrames,
} from "./desktopHarness";
import { prunePanelGroupCache } from "../../src/components/ChatApp";
import type {
  DevServerCandidate,
  DevServerEntry,
  DevServerLogLine,
} from "../../src/types";

/**
 * ChatApp 里「开发服务器」的接线（spec desktop/desktop-dev-servers.md）。
 *
 * 组件自己的用例（serversCard / devServersMenu / devServersStartPage /
 * devServerLogs）钉的是「给定 props 画成什么样」；这里钉的是**接线**：host 广播
 * 怎么落到状态、状态怎么挑出本会话那几条、点击最终发出哪条 `desktop*` 命令。
 * 所以断言一律看两样东西：发出去的宿主消息（`sentCommands`）与屏上真实的
 * 节点（信息栏卡片 / 预览面板里的下拉与日志区）。
 *
 * 桌面端分支由 `desktopHarness` 打开（`data-host="desktop"` + 真分屏骨架），
 * 服务归属按会话工作根过滤，所以夹具里给了两条不同 workdir 的条目。
 *
 * 每条钉什么、哪处改坏会让它红（都已实测过一遍变异）：
 * 1. devServersChange 广播 → 卡片在信息栏出现，且只列本会话工作根的服务；空数组
 *    时整卡不渲染。改坏：把 ChatApp 里 devServersForWorkdir 的 filter 去掉，两行都出来。
 * 2. devServerLogAppend 追加 / desktopDevServerLogsResult 整份替换。改坏：把追加
 *    分支的 merged 写成 [...lines]，历史行被冲掉。
 * 3. 新变 failed 自动展开日志区并补一份历史。改坏：把 handler 里那条 failed 判定
 *    换掉，日志区永远不自己打开。
 * 4. 行尾「停止」只发 desktopDevServerStop、不串到行的「打开」；点运行中那行按
 *    **实际端口**开预览。改坏：删掉 ServersCard 里的 stopPropagation（顺手开了日志）、
 *    或把预览地址写成固定端口。
 * 5. 点未运行那行不启动任何东西。改坏：让行点击顺手发一条 desktopDevServerStart。
 * 6. 下拉四类操作各发对应命令（start 按 name、stop 按 id、stopAll 要二次确认、
 *    显示日志挑在跑的那个），而「让 AI 识别」只写输入框、一条 desktop* 都不发。
 *    改坏：交换命令字面量 / 让「让 AI 识别」多发一条。
 * 7. 动作回包 ok:false 弹 error toast（文案取 error，缺省「操作失败」）。改坏：把
 *    ok === false 换成 ok === true。
 * 8. 空页 + 无配置时自动发现一次；不可用候选没有「用这个」；「用这个」发 add。
 *    改坏：去掉 devServerDiscoverKeyRef 那道闸（配置变空后 effect 重跑就会再扫
 *    一遍）、或让「用这个」改发 start。
 * 9. 点「运行」= 启动 + 打开预览（场景 5）：等 running 后按**实际端口**导航。
 *    改坏：把 handleStartDevServer 里那句 devServerPendingPreviewRef 赋值删掉 ——
 *    服务会起，但预览停在空页，用户还得再点一次行。
 */

const WORKDIR = "/repo/app";
const OTHER_WORKDIR = "/repo/api";

/** 一条服务实例：只写关心的字段，其余按宿主的默认形状补齐。 */
function server(
  over: Partial<DevServerEntry> & {
    id: string;
    name: string;
    status: DevServerEntry["status"];
  },
): DevServerEntry {
  return { workdir: WORKDIR, ...over };
}

/** 宿主侧的某类命令（按发送顺序）。 */
const sentTo = (vscode: { postMessage: unknown }, command: string) =>
  sentCommands(vscode).filter((message) => message.command === command);

/** 信息栏「服务」卡的行。 */
const rows = () => screen.queryAllByTestId("servers-row");

/** 一行服务输出（宿主下发的形状：行、出口、时刻）。 */
const logLine = (
  line: string,
  stream: DevServerLogLine["stream"] = "stdout",
): DevServerLogLine => ({ line, stream, timestamp: 0 });

/** 日志区当前渲染出的行文本（按 DOM 顺序）。 */
const logLines = () =>
  screen.getAllByTestId("dev-server-logs-line").map((node) => node.textContent);

/**
 * 起一个桌面端会话并等布局落地。
 *
 * 信息栏默认是收起的（spec desktop-session-rail.md 场景 18），这一列要不要画还
 * 取决于实测行宽 —— 所以 before 各用例先打开偏好，这里再等两帧把行宽量出来。
 * 会话本身得先「开始」：新对话页上整列不出现（场景 51），服务卡也就无从谈起，
 * 所以这里用带一条用户消息的 boots（`bootDesktopInSession`）。
 */
async function bootDevServers() {
  const { vscode } = renderDesktopApp();
  bootDesktopInSession({ workdir: WORKDIR });
  await twoFrames();
  return vscode;
}

/** 打开一个空预览页：面板空态里点「预览」（spec 场景 19 的「空页」）。 */
async function openBlankPreview() {
  fireEvent.click(screen.getByTestId("panel-toggle-btn"));
  fireEvent.click(screen.getByTestId("panel-empty-item-preview"));
  await waitFor(() =>
    expect(screen.getByTestId("preview-tab-new")).toBeTruthy(),
  );
  await twoFrames();
}

/** 打开预览面板头部的「服务」下拉（锚定位置要量一次触发按钮才挂上浮层）。 */
async function openServersMenu() {
  fireEvent.click(screen.getByTestId("dev-servers-menu-trigger"));
  await waitFor(() =>
    expect(screen.getByTestId("dev-servers-menu")).toBeTruthy(),
  );
}

/** 下拉里的某一条服务行。 */
const menuRow = (name: string) =>
  screen
    .getAllByTestId("dev-servers-menu-row")
    .find((row) => row.dataset.serverName === name)!;

/** 推一份服务快照（宿主广播，不带 paneId 归属）。 */
function pushServers(servers: DevServerEntry[]) {
  act(() => sendCommand("devServersChange", { servers }));
}

beforeEach(() => {
  window.waveHostType = "desktop";
  window.localStorage.setItem("wave.chat.sessionRailShown", "1");
  prunePanelGroupCache(new Set());
});

afterEach(() => {
  window.localStorage.clear();
  delete window.waveHostType;
  prunePanelGroupCache(new Set());
  resetHostTier();
  resetPanelState();
});

describe("ChatApp · 开发服务器接线", () => {
  it("devServersChange 广播后只列本会话工作根的服务；空数组时整卡不渲染", async () => {
    const vscode = await bootDevServers();
    // 一开始没有任何服务：卡片不存在（spec 场景 3「不占位」）。
    expect(screen.queryByTestId("session-rail-card-servers")).toBeNull();

    pushServers([
      server({ id: "web", name: "web", status: "running", port: 5173 }),
      server({
        id: "api",
        name: "api",
        status: "running",
        port: 3000,
        workdir: OTHER_WORKDIR,
      }),
    ]);
    await twoFrames();

    // 卡片出现在信息栏里，且只有 workdir == 本会话工作根的那一条（场景 1/13）。
    const card = screen.getByTestId("session-rail-card-servers");
    expect(within(card).getByText("服务")).toBeTruthy();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].dataset.serverId).toBe("web");
    expect(within(card).queryByText("api")).toBeNull();
    expect(within(card).getByText("localhost:5173")).toBeTruthy();
    // 快照要按当前工作根取：这一条应带上本实例发过的 desktopDevServersSync。
    expect(sentTo(vscode, "desktopDevServersSync")).toContainEqual(
      expect.objectContaining({ workdir: WORKDIR }),
    );

    // 全空：卡片跟着消失，列里不再占位。
    pushServers([]);
    await twoFrames();
    expect(screen.queryByTestId("session-rail-card-servers")).toBeNull();
  });

  it("devServerLogAppend 追加行，desktopDevServerLogsResult 整份替换", async () => {
    const vscode = await bootDevServers();
    pushServers([server({ id: "web", name: "web", status: "stopped" })]);
    await twoFrames();

    // 点未运行的那一行：只开面板看日志，不启动任何东西（spec 场景 10）。
    fireEvent.click(rows()[0]);
    await waitFor(() =>
      expect(screen.getByTestId("dev-server-logs")).toBeTruthy(),
    );

    // 打开日志区先向宿主补一份历史缓冲（场景 15/18）。
    const requests = sentTo(vscode, "desktopDevServerLogs");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual(
      expect.objectContaining({ workdir: WORKDIR, id: "web" }),
    );
    // 日志请求也是「一次性请求」：回包按 requestId 归位（ReplyAttribution）。
    expect(typeof requests[0].requestId).toBe("string");
    // 还没有输出时是「等待输出…」，不是一块空白（场景 17）。
    expect(screen.getByTestId("dev-server-logs-empty").textContent).toBe(
      "等待输出…",
    );

    // 整份历史：两行。
    act(() =>
      sendHostMessage({
        command: "desktopDevServerLogsResult",
        requestId: requests[0].requestId as string,
        serverId: "web",
        lines: [
          logLine("VITE v5.0.0 ready"),
          logLine("Local: http://localhost:5173"),
        ],
      }),
    );
    expect(logLines()).toEqual([
      "VITE v5.0.0 ready",
      "Local: http://localhost:5173",
    ]);

    // 追加：广播式的尾部追加，不替换已有行（场景 16 的出口顺序）。
    act(() =>
      sendHostMessage({
        command: "devServerLogAppend",
        serverId: "web",
        lines: [logLine("hmr update /src/App.tsx", "stderr")],
      }),
    );
    expect(logLines()).toEqual([
      "VITE v5.0.0 ready",
      "Local: http://localhost:5173",
      "hmr update /src/App.tsx",
    ]);
    expect(
      screen
        .getAllByTestId("dev-server-logs-line")
        .map((n) => n.dataset.stream),
    ).toEqual(["stdout", "stdout", "stderr"]);

    // 新一轮的整份缓冲：替换而不是追加（否则日志区会同时显示两次运行的输出）。
    act(() =>
      sendHostMessage({
        command: "desktopDevServerLogsResult",
        requestId: "dev-server-99",
        serverId: "web",
        lines: [logLine("第二次启动")],
      }),
    );
    expect(logLines()).toEqual(["第二次启动"]);
  });

  it("服务新变 failed 时自动展开日志区，并向宿主补一份历史缓冲", async () => {
    const vscode = await bootDevServers();
    // 先跑起来，再失败：只有「相对上一份快照新变成 failed」才自动展开（场景 8）。
    pushServers([
      server({ id: "web", name: "web", status: "running", port: 5173 }),
    ]);
    await twoFrames();
    await openBlankPreview();
    // 面板开着、日志区还收着。
    expect(screen.queryByTestId("dev-server-logs")).toBeNull();

    pushServers([
      server({
        id: "web",
        name: "web",
        status: "failed",
        error: "端口 3000 被占用",
      }),
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("dev-server-logs")).toBeTruthy(),
    );
    // 展开的是失败的那一个服务的日志（不是上一次点开的那个）。
    expect(screen.getByTestId("dev-server-logs").dataset.serverId).toBe("web");

    // 同时要一份历史缓冲：失败往往发生在用户打开面板之前，只等后续追加只能
    // 看到半截（场景 8/15）。
    // 只认 pane 自己发的那一条：这条自动展开走的是 handler 里的直发路径，
    // 根实例（无 paneId）也会收到同一条广播并各发一次。
    const requests = sentTo(vscode, "desktopDevServerLogs").filter(
      (message) => message.id === "web" && message.paneId === "pane-1",
    );
    expect(requests).toHaveLength(1);
    expect(typeof requests[0].requestId).toBe("string");
  });

  it("卡片行尾「停止」只发 desktopDevServerStop，不触发行的跳转；点运行中那行开预览", async () => {
    const vscode = await bootDevServers();
    pushServers([
      server({ id: "web", name: "web", status: "running", port: 5173 }),
      server({ id: "docs", name: "docs", status: "stopped" }),
    ]);
    await twoFrames();

    const rowOf = (id: string) =>
      rows().find((row) => row.dataset.serverId === id)!;

    fireEvent.click(within(rowOf("web")).getByTestId("servers-stop"));
    const stops = sentTo(vscode, "desktopDevServerStop");
    expect(stops).toHaveLength(1);
    expect(stops[0].id).toBe("web");
    // 「停止」不是「打开这个服务」：不补日志、不开面板（否则一次点击干了两件事）。
    expect(sentTo(vscode, "desktopDevServerLogs")).toHaveLength(0);
    expect(screen.queryByTestId("dev-server-logs")).toBeNull();
    expect(screen.queryByTestId("preview-pane")).toBeNull();

    // 点运行中的那一行 = 在右侧预览面板打开 localhost:<实际端口> + 展开它的日志
    // （场景 10）。地址必须用实际端口（避让过也指得对，场景 12）。
    fireEvent.click(rowOf("web"));
    await waitFor(() =>
      expect(screen.getByTestId("preview-pane")).toBeTruthy(),
    );
    expect(
      screen
        .getByTestId("preview-pane")
        .querySelector("webview")
        ?.getAttribute("src"),
    ).toBe("http://localhost:5173");
    expect(
      sentTo(vscode, "desktopDevServerLogs").map((message) => message.id),
    ).toEqual(["web"]);
  });

  it("点未运行那行不启动任何东西：只开空预览页并请求日志", async () => {
    const vscode = await bootDevServers();
    pushServers([server({ id: "docs", name: "docs", status: "stopped" })]);
    await twoFrames();

    fireEvent.click(rows()[0]);
    await waitFor(() =>
      expect(screen.getByTestId("dev-server-logs")).toBeTruthy(),
    );
    // 没有地址可加载 ⇒ 开的是空预览页，绝不替用户启动进程（场景 10 末句 / 非目标）。
    expect(screen.getByTestId("preview-tab-new")).toBeTruthy();
    expect(sentTo(vscode, "desktopDevServerStart")).toHaveLength(0);
    expect(sentTo(vscode, "desktopDevServerAdd")).toHaveLength(0);
    expect(
      sentTo(vscode, "desktopDevServerLogs").map((message) => message.id),
    ).toEqual(["docs"]);
  });

  it("下拉：运行 / 停止 / 全部停止 / 显示日志各发对应命令，「让 AI 识别」只写输入框", async () => {
    const vscode = await bootDevServers();
    pushServers([
      server({ id: "web", name: "web", status: "running", port: 5173 }),
      server({ id: "api", name: "api", status: "running", port: 3000 }),
      server({ id: "docs", name: "docs", status: "stopped" }),
    ]);
    await twoFrames();
    await openBlankPreview();
    await openServersMenu();

    // 「运行」：按**名字**发（宿主拿名字在当前工作根里找配置并 spawn）。
    fireEvent.click(
      within(menuRow("docs")).getByTestId("dev-servers-menu-run"),
    );
    const starts = sentTo(vscode, "desktopDevServerStart");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toEqual(
      expect.objectContaining({ name: "docs", workdir: WORKDIR }),
    );

    // 「停止」：按 id 发（同名服务可能在别的工作根里存在）。
    fireEvent.click(
      within(menuRow("web")).getByTestId("dev-servers-menu-stop"),
    );
    expect(
      sentTo(vscode, "desktopDevServerStop").map((message) => message.id),
    ).toEqual(["web"]);

    // 「全部停止」两段式（场景 9）：第一下只出确认，第二下才真发。
    fireEvent.click(screen.getByTestId("dev-servers-menu-stop-all"));
    expect(sentTo(vscode, "desktopDevServerStopAll")).toHaveLength(0);
    fireEvent.click(
      screen.getByTestId("dev-servers-menu-stop-all-confirm-yes"),
    );
    expect(sentTo(vscode, "desktopDevServerStopAll")).toHaveLength(1);

    // 「显示服务日志」：优先挑在跑的那一个，点完菜单收起、日志区打开（场景 14/15）。
    fireEvent.click(screen.getByTestId("dev-servers-menu-toggle-logs"));
    expect(
      sentTo(vscode, "desktopDevServerLogs").map((message) => message.id),
    ).toEqual(["web"]);
    expect(screen.queryByTestId("dev-servers-menu")).toBeNull();
    expect(screen.getByTestId("dev-server-logs")).toBeTruthy();

    // 「让 AI 识别」：提示词只追加进输入框，发不发由用户决定（场景 23）。
    const before = sentCommands(vscode).filter((message) =>
      String(message.command).startsWith("desktop"),
    ).length;
    await openServersMenu();
    fireEvent.click(screen.getByTestId("dev-servers-menu-ask-ai"));
    expect(screen.getByTestId("message-input").textContent).toContain(
      ".wave/launch.json",
    );
    // 一个 desktop* 命令都没多发：应用不替用户起模型调用、不写文件。
    expect(
      sentCommands(vscode).filter((message) =>
        String(message.command).startsWith("desktop"),
      ),
    ).toHaveLength(before);
  });

  it("点「运行」后服务就绪时自动把预览指向实际端口，不必再点一次行（场景 5）", async () => {
    const vscode = await bootDevServers();
    pushServers([
      server({
        id: "docs",
        name: "docs",
        status: "stopped",
        configuredPort: 3000,
      }),
    ]);
    await twoFrames();
    await openBlankPreview();
    await openServersMenu();

    fireEvent.click(
      within(menuRow("docs")).getByTestId("dev-servers-menu-run"),
    );
    expect(
      sentTo(vscode, "desktopDevServerStart").map((message) => message.name),
    ).toEqual(["docs"]);
    // 就绪前不许抢跑：端口这时还没定，猜一个就会指到别人的服务上（场景 12）。
    expect(screen.getByTestId("preview-tab-new")).toBeTruthy();
    expect(
      screen
        .getByTestId("preview-pane")
        .querySelector("webview")
        ?.getAttribute("src") ?? null,
    ).toBeNull();

    // 宿主就绪后推 running —— 端口被避让过（配置 3000，实际 3001）。
    pushServers([
      server({
        id: "docs",
        name: "docs",
        status: "running",
        port: 3001,
        configuredPort: 3000,
      }),
    ]);
    // 就绪后自己切到实际端口那张页（用户不必再点一次行）。
    const srcs = () =>
      screen
        .getAllByTestId("preview-pane")
        .map((pane) => pane.querySelector("webview")?.getAttribute("src"));
    await waitFor(() => expect(srcs()).toContain("http://localhost:3001"));
  });

  it("动作回包 ok:false 时弹 error toast：文案取 error 字段，缺省「操作失败」", async () => {
    await bootDevServers();

    act(() =>
      sendHostMessage({
        command: "desktopDevServerStartResult",
        requestId: "dev-server-1",
        name: "web",
        ok: false,
        error: "端口 3000 被占用，且 autoPort 为 false",
      }),
    );
    // 这几种动作只可能由用户当面触发：静默失败读起来就是「点了没反应」（场景 8/21）。
    const errorToasts = screen
      .getAllByTestId("toast")
      .filter((toast) =>
        (toast.textContent ?? "").includes("autoPort 为 false"),
      );
    expect(errorToasts.length).toBeGreaterThan(0);
    expect(errorToasts[0].className).toContain("toast--error");

    // 宿主没给原因时也不能念空字符串。
    act(() =>
      sendHostMessage({
        command: "desktopDevServerStopAllResult",
        requestId: "dev-server-2",
        ok: false,
      }),
    );
    expect(
      screen
        .getAllByTestId("toast")
        .some((toast) => toast.textContent === "操作失败"),
    ).toBe(true);
  });

  it("空预览页 + 无配置时自动发现一次；不可用候选没有「用这个」，可用的一键写入配置", async () => {
    const vscode = await bootDevServers();
    await openBlankPreview();

    // 进空页就自动跑一次（纯本地读文件：不需要用户点、不调模型、不进对话，场景 19）。
    await waitFor(() =>
      expect(sentTo(vscode, "desktopDevServersDiscover")).toHaveLength(1),
    );
    const discover = sentTo(vscode, "desktopDevServersDiscover")[0];
    expect(discover).toEqual(expect.objectContaining({ workdir: WORKDIR }));
    expect(typeof discover.requestId).toBe("string");
    // 识别中：局部一行字，整块区域照常可用（场景 19「不得阻塞其他操作」）。
    expect(screen.getByTestId("dev-servers-start").dataset.loading).toBe(
      "true",
    );

    const candidates: DevServerCandidate[] = [
      {
        name: "dev",
        framework: "vite",
        port: 5173,
        runtimeExecutable: "pnpm",
        runtimeArgs: ["run", "dev"],
      },
      {
        name: "start",
        framework: "unknown",
        port: 3000,
        runtimeExecutable: "sh",
        runtimeArgs: ["-c", "npm start"],
        blockedReason: "shell-metachar",
      },
    ];
    act(() =>
      sendHostMessage({
        command: "desktopDevServersDiscoverResult",
        requestId: discover.requestId as string,
        candidates,
        unavailableCount: 0,
      }),
    );

    const startRows = screen.getAllByTestId("dev-servers-start-row");
    expect(startRows.map((row) => row.dataset.candidateName)).toEqual([
      "dev",
      "start",
    ]);
    // 不合规的候选标成不可用并给原因，且**不给**「用这个」（场景 22）。
    expect(startRows[1].dataset.blocked).toBe("true");
    expect(
      within(startRows[1]).queryByTestId("dev-servers-start-use"),
    ).toBeNull();
    expect(
      within(startRows[1]).getByTestId("dev-servers-start-blocked").textContent,
    ).toBe("命令包含 shell 操作符");

    fireEvent.click(within(startRows[0]).getByTestId("dev-servers-start-use"));
    const adds = sentTo(vscode, "desktopDevServerAdd");
    expect(adds).toHaveLength(1);
    // 整条候选原样交给宿主（它负责校验、追加到 configurations 末尾并启动）。
    expect(adds[0].candidate).toEqual(candidates[0]);
    expect(adds[0]).toEqual(expect.objectContaining({ workdir: WORKDIR }));

    // 同一趟空页只扫一次：会话期间配置又变成「有 → 没有」（场景 24 的另一面）
    // 会让这条 effect 重跑，但不该再扫一遍；没有 devServerDiscoverKeyRef 这道闸，
    // 这里就会是第二次发现。
    pushServers([server({ id: "web", name: "web", status: "stopped" })]);
    await twoFrames();
    pushServers([]);
    await twoFrames();
    expect(sentTo(vscode, "desktopDevServersDiscover")).toHaveLength(1);
    // 候选没被清掉：用户手上的那一屏结果还在。
    expect(screen.getAllByTestId("dev-servers-start-row")).toHaveLength(2);
  });

  it("换一个新的空页会重扫一次（静态发现结果不缓存）", async () => {
    const vscode = await bootDevServers();
    await openBlankPreview();
    await waitFor(() =>
      expect(sentTo(vscode, "desktopDevServersDiscover")).toHaveLength(1),
    );

    // 规格「静态发现」第 5 条：结果不缓存，每次进入空页重扫一次（配置仍为空时）
    // —— 用户完全可能在两次之间才把启动脚本写好。这里的「进入」按页签算：页签条
    // 的「＋」再开一个预览页就是新的一趟。改坏：把闸的键退回「只看工作根」，
    // 这里就永远只有一次。
    fireEvent.click(screen.getByTestId("panel-tabs-add"));
    await waitFor(() =>
      expect(screen.getByTestId("panel-toggle-menu")).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId("panel-toggle-item-preview"));

    await waitFor(() =>
      expect(sentTo(vscode, "desktopDevServersDiscover")).toHaveLength(2),
    );
  });
});
