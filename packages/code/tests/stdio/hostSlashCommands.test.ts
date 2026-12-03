import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  HOST_SLASH_COMMANDS,
  hostSlashCommandsFor,
  parseHostSurface,
  toSlashCommandInfo,
} from "../../src/stdio/hostSlashCommands.js";
import { REMOTE_ALLOWED_METHODS } from "../../src/remote/remoteControlService.js";

/**
 * spec ui/slash-commands.md「弹窗里的宿主命令只有一份表——由服务端下发并按入口
 * 过滤」的用例。这里钉的不是文案，而是**各入口看到哪一批**：表与执行点分居两处
 * 之后，只有用例能把「表声称支持」和「该入口真的实现了」绑在一起。
 */

const ALL_SURFACES = ["desktop", "vscode", "jetbrains", "remote-page"] as const;

function idsFor(surface: (typeof ALL_SURFACES)[number]): string[] {
  return hostSlashCommandsFor(surface).map((command) => command.id);
}

function idsForAllSurfaces(): string[] {
  return HOST_SLASH_COMMANDS.map((command) => command.id);
}

test("每个入口拿到的正是它那份表：桌面 21 / VS Code 19 / JB 18 / 远控页 10", () => {
  // 数字是**能力盘点**，不是排版偏好：改动这张表就要连带确认对应入口真的能执行
  // 新加的那条（见下面的对齐用例），否则就是把一条点了没反应的行塞给用户。
  expect(idsFor("desktop")).toHaveLength(21);
  expect(idsFor("vscode")).toHaveLength(19);
  expect(idsFor("jetbrains")).toHaveLength(18);
  // 10 条，但**前台 CLI 承接时会少一条**（`/resume`，宿主在回包前自己删）：
  // 表的 `surfaces` 是入口的上限，宿主再收窄（commands/slash-commands.md 场景 4）。
  expect(idsFor("remote-page")).toHaveLength(10);
});

test("各 GUI 入口的差异只有拍板的这五条", () => {
  const desktop = idsFor("desktop");
  const vscode = idsFor("vscode");
  const jetbrains = idsFor("jetbrains");

  // 桌面端整端移除 `/clear`（2026-09-05 拍板，clear-command.md）。
  expect(desktop).not.toContain("clear");
  expect(vscode).toContain("clear");
  expect(jetbrains).toContain("clear");

  // JB 没有 `/config`（设置页在自己的菜单里）。
  expect(desktop).toContain("config");
  expect(vscode).toContain("config");
  expect(jetbrains).not.toContain("config");

  // `/diff` 只给桌面端：差异面板长在右侧面板槽位里，那槽位只在桌面端渲染
  // （desktop/desktop-diff-panel.md）；插件端用编辑器自己的 diff 视图，远控页
  // 没有面板机制 —— 列给它们就是点了没反应的行。
  expect(desktop).toContain("diff");
  expect(vscode).not.toContain("diff");
  expect(jetbrains).not.toContain("diff");

  // `/export` 同理只给桌面端：它落的是一个 `tar.gz` 归档，要靠主进程的原生
  // 「保存」对话框和 `shell.showItemInFolder`（commands/export-command.md）。
  // 插件端能落盘的地方是编辑器工作区，远控页根本没有磁盘写入权限。
  expect(desktop).toContain("export");
  expect(vscode).not.toContain("export");
  expect(jetbrains).not.toContain("export");

  // `/add-dir` 只给桌面端（spec desktop/desktop-session-rail.md「/add-dir ——
  // 同一个能力的第二个入口」）：空参数要主进程的系统目录选择器、带路径要桌面宿主
  // 的加目录动作，插件端与远控页没有这两样 —— 列给它们就是点了没反应的行。
  expect(desktop).toContain("add-dir");
  expect(vscode).not.toContain("add-dir");
  expect(jetbrains).not.toContain("add-dir");

  // 其余完全一致 —— 三个 GUI 入口之间不再有第六种差异：桌面端 = VS Code 去掉
  // `/clear`、加上 `/diff` `/export` `/add-dir`，JB = VS Code 去掉 `/config`。
  expect(
    desktop.filter(
      (id) => id !== "diff" && id !== "export" && id !== "add-dir",
    ),
  ).toEqual(vscode.filter((id) => id !== "clear"));
  expect(jetbrains).toEqual(vscode.filter((id) => id !== "config"));
});

test("远控页只拿页面上真能执行的那 10 条，界面类的一条都不给", () => {
  expect(idsFor("remote-page")).toEqual([
    "status",
    "context",
    "clear",
    "compact",
    "tasks",
    "workflows",
    "rewind",
    "resume",
    "btw",
    // `/focus` 2026-12-01 加入：折叠是 webview 自己的渲染，不问宿主能力
    // （spec ui/focus-view.md 场景 1 与「覆盖的粒度」）。
    "focus",
  ]);
  // 设置页 / 插件市场 / 计划预览 / 远程控制自身：页面上没有承载它们的界面
  // （remote/remote-web.md 场景 21），所以一条都不能出现在弹窗里。`/resume`
  // 2026-11-01 解禁（磁盘历史会话有了新的读取路径，见「手机端也能接着磁盘上的
  // 历史会话聊」），不再属于这一列。
  for (const id of [
    "config",
    "plugin",
    "reload-plugins",
    "mcp",
    "remote-control",
    "agents",
    "skills",
    "hooks",
    "plan",
  ]) {
    expect(idsFor("remote-page")).not.toContain(id);
  }
});

test("远控页那 10 条对应的远端方法都在白名单里", () => {
  // 「弹窗里有 ⇒ 点了真的有效」。页面上的命令最终都落成远端 RPC，白名单是那道
  // 唯一的门；把两者钉在一起，才不会出现「点了回 -32601，提示去升级机器版本」。
  const remoteMethods: Record<string, string[]> = {
    // 只读弹窗：数据来自页面已经收到的状态/通知，不需要额外请求。
    status: [],
    // 构成表要现算（分项估算 + 上次响应的实测总量），所以走一条只读 RPC。
    context: ["getContextBreakdown"],
    tasks: [],
    compact: ["compact"],
    workflows: ["getWorkflowRuns"],
    rewind: ["listRewindCheckpoints", "rewindToMessage"],
    btw: ["askBtw"],
    clear: ["clearMessages"],
    // 读列表 + 打开一条：打开走的是 `initialize` 的 `restoreSessionId`
    // （**新建**一条会话从那份历史恢复），`restoreSession` 仍在白名单外。
    resume: ["listAllSessions", "initialize"],
    // 纯渲染状态：拦在页面自己手里（`handleSendMessage` 里那条 `/focus` 分支），
    // 一个远端方法都不需要 —— 它不读也不写持久默认 `viewMode`。
    focus: [],
  };

  const listed = idsFor("remote-page");
  // 映射表本身也得跟着表走：漏一条就等于跳过了那条命令的对齐检查。
  expect(Object.keys(remoteMethods).sort()).toEqual([...listed].sort());

  for (const commandId of listed) {
    for (const method of remoteMethods[commandId]) {
      expect(
        REMOTE_ALLOWED_METHODS.has(method),
        `${commandId} 依赖远端方法 ${method}，但它不在白名单里`,
      ).toBe(true);
    }
  }
});

test("表里说某入口支持的每一条，webview 里都有一条以它为准的拦截分支", async () => {
  // 表的 `surfaces` 是**能力**声明：说某入口能看到这条，就意味着该入口点下去真能
  // 执行。执行点在共享 webview 的拦截 switch 里（`ChatApp.tsx` 按 `/名字` 逐一
  // 分支，四个入口共用同一份 UI）。所以这里反过来查一遍：表里出现的每个名字，
  // 都有对应的字面量分支 —— 否则就是把一条点了没反应的行塞进弹窗。
  const chatApp = await readFile(
    fileURLToPath(
      new URL("../../../webview/src/components/ChatApp.tsx", import.meta.url),
    ),
    "utf8",
  );

  // 带参数的命令拦的是正则（`/^\/focus(?:\s+(on|off))?$/i`），不是字面量比较，
  // 所以两种形态都算：字面量分支，或正则里以这个命令名打头。
  const hasBranch = (id: string) =>
    chatApp.includes(`"/${id}"`) || chatApp.includes(`\\/${id}`);

  for (const command of HOST_SLASH_COMMANDS) {
    expect(
      hasBranch(command.id),
      `${command.id} 在表里，但 webview 没有以 "${command.id}" 为准的拦截分支`,
    ).toBe(true);
  }
});

test("回包形状只带白名单字段（id / name / description / runOnSelect / argumentHint）—— 没有 handler", () => {
  // `handler` 与其它内部字段一律不过线；可选字段按条目是否真设置来带。
  const ALLOWED_KEYS = [
    "argumentHint",
    "description",
    "id",
    "name",
    "runOnSelect",
  ];
  for (const surface of ALL_SURFACES) {
    for (const command of hostSlashCommandsFor(surface)) {
      expect(command.id).toBe(command.name);
      expect(command.description).not.toHaveLength(0);
      const keys = Object.keys(command);
      expect(
        keys.filter((key) => !ALLOWED_KEYS.includes(key)),
        `${command.id} 过线了白名单之外的字段`,
      ).toEqual([]);
      expect(keys).toEqual(
        expect.arrayContaining(["description", "id", "name"]),
      );
    }
  }
});

test("插入型只有 /add-dir 与 /btw", () => {
  // 选中行为的唯一判据是 `runOnSelect`（webview 不再自带命令名名单）：`/btw` 要
  // 让用户接着补问题、`/add-dir` 的路径要用户自己挑或敲，所以只插 `/btw `
  // `/add-dir `；其余都是打开某个界面或直接执行（裸 `/add-dir` 的空参数分支由
  // 宿主在收到这条文本时才弹选择器，见 desktop/desktop-session-rail.md 场景 90）。
  const insertOnly = HOST_SLASH_COMMANDS.filter(
    (command) => !command.runOnSelect,
  ).map((command) => command.id);
  expect(insertOnly).toEqual(["add-dir", "btw"]);
});

test("表里的 id 不重复，且每个入口的排列顺序与表一致", () => {
  const ids = idsForAllSurfaces();
  expect(new Set(ids).size).toBe(ids.length);

  // 顺序由表决定（弹窗按原样渲染），所以过滤不能打乱它。
  const tableOrder = new Map(ids.map((id, index) => [id, index]));
  for (const surface of ALL_SURFACES) {
    const order = idsFor(surface).map((id) => tableOrder.get(id) as number);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  }
});

test("toSlashCommandInfo 丢掉 handler，只留 skillSource 真设置时的标记", () => {
  expect(
    toSlashCommandInfo({
      id: "review",
      name: "review",
      description: "技能：代码评审",
      skillSource: "user",
      handler: () => {},
    } as Parameters<typeof toSlashCommandInfo>[0]),
  ).toEqual({
    id: "review",
    name: "review",
    description: "技能：代码评审",
    skillSource: "user",
  });

  // 普通命令不带 `skillSource` 键：webview 靠「有没有这个字段」判断来源标签。
  expect(
    toSlashCommandInfo({
      id: "ship",
      name: "ship",
      description: "自定义命令",
      handler: () => {},
    } as Parameters<typeof toSlashCommandInfo>[0]),
  ).toEqual({ id: "ship", name: "ship", description: "自定义命令" });
});

test("argumentHint 随命令一起过线，没写就不带这个键", () => {
  // spec ui/slash-commands.md「命令的作者能给出参数提示」：前端只能画它拿到的
  // 东西，所以 hint 必须在这一层透传，且缺省时不能凭空造一个空串键。
  expect(
    toSlashCommandInfo({
      id: "deploy",
      name: "deploy",
      description: "部署",
      argumentHint: "[环境]",
      handler: () => {},
    } as Parameters<typeof toSlashCommandInfo>[0]),
  ).toEqual({
    id: "deploy",
    name: "deploy",
    description: "部署",
    argumentHint: "[环境]",
  });

  // 宿主表里接受参数的三条才带提示：`/add-dir` 能带路径（不带就弹选择器）、
  // `/btw` 要把问题补完（插入型）、`/focus` 要选 on/off（选中即执行，参数是
  // 可选的）。其余都是「点了就打开某个界面」，给它挂个提示反而误导。
  const hinted = hostSlashCommandsFor("desktop").filter(
    (command) => command.argumentHint !== undefined,
  );
  expect(hinted.map((command) => command.id)).toEqual([
    "add-dir",
    "btw",
    "focus",
  ]);
  expect(hinted.map((command) => command.argumentHint)).toEqual([
    "[path]",
    "[你的问题]",
    "[on|off]",
  ]);
});

test("parseHostSurface 只认四个入口，其余（含缺失）一律 undefined", () => {
  for (const surface of ALL_SURFACES) {
    expect(parseHostSurface(surface)).toBe(surface);
  }
  // 旧客户端不带这个字段 —— 拿到的还是 SDK 那一半，不能凭空多出本地命令。
  expect(parseHostSurface(undefined)).toBeUndefined();
  expect(parseHostSurface("cli")).toBeUndefined();
  expect(parseHostSurface("")).toBeUndefined();
  expect(parseHostSurface(1)).toBeUndefined();
});
