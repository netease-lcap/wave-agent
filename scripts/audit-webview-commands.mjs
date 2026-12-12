#!/usr/bin/env node
/**
 * webview→host 消息契约护栏审计（2026-09-04 起，见报告「方向 2」）。
 *
 * 背景：webview 通过 `vscode.postMessage({ command: "xxx", ... })` 向宿主发命令，
 * 各宿主在 4 个路由实例各自注册处理（vscode chat 路由 / vscode settings tab 路由 /
 * desktop 单路由 / jetbrains 单 when）。命令字面量过去散落 webview，host 漏接
 * 编译期不报，用户点到才爆（#2086 getProjectSettings/setBuiltinPluginEnabled 漏
 * settings 路由、JB backgroundCurrentTask 漏接等）。
 *
 * 本脚本做静态覆盖审计，漏接即非零退出（CI 红）：
 *   1) 扫 packages/webview/src 所有发送点（剥注释后匹配 `command: "X"` 字面量），
 *      并按发送文件归类到 surface（chat / settings / desktop-chrome）。
 *   2) 扫 4 个路由实例的 case/when 注册集合。
 *   3) 按「surface → 必达路由」规则断言每个可达命令两端都已注册；并反查 host 侧
 *      独有 case（webview 永不发送的），只允许出现在下方 LEGACY_HOST_CASES 清单
 *      （已确认的遗留/宿主主动发起命令），否则视为新增死注册并报错。
 *
 * 标准流程（新增命令 / 新增路由 handler 时）：
 *   - 新增 webview 发送命令：在组件里加 `postMessage({ command: "newCmd", ... })`
 *     字面量 → 跑 `node scripts/audit-webview-commands.mjs` 会列出它在哪些宿主路由
 *     漏注册 → 逐个补齐（chat 类补 vscode_chat+desktop+jetbrains，设置页类还要补
 *     vscode settings 路由）。
 *   - **别忘第五个宿主**：手机页（`packages/webview/remote/shim.js`）跑的是同一份
 *     bundle，webview 在非桌面宿主发的命令它都会收到。要么给 shim 加 `case` 转中继，
 *     要么登记进 shim 的 `UNSUPPORTED_NO_REPLY`（静默丢弃，不贴「还没有接通」）。
 *     两条都占不上，3c 断言会红。
 *   - host 侧主动发起/遗留命令（webview 不发，如 getAuthStatus/getWorkflowRuns）：
 *     不会漏报；但若在 host 开关里新增一个 webview 永不发送的 case，本脚本会红，
 *     需把它登记进 LEGACY_HOST_CASES（附注释）或删除该 case。
 *   - 清理 host 死注册：先从 LEGACY_HOST_CASES 摘除再删 case。
 *
 * 已知保守偏差：ChatApp.tsx 同时是 desktop 设置全页的宿主（isDesktop 分支内发
 * getConfiguration/getAgentsContent），静态扫描无法识别该门控，因此这类命令会
 * 同时要求 vscode_chat 路由注册（现状 vscode 确实保留着 legacy 副本）。待方向
 * 3（路由表驱动收拢）落地时再把这类命令移入 SPECIFIC_REQUIREMENTS 修正。
 *
 * 用法：node scripts/audit-webview-commands.mjs   （exit 0 = 通过）
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// `new URL("..", import.meta.url).pathname` keeps the leading slash that a
// file:// URL carries, so on Windows it yields "/C:/repo/" and the `join` below
// turns it into "C:\C:\repo\packages/webview/src" — the script died with
// scandir ENOENT on every Windows checkout (the CI job is Linux, so it never
// showed). fileURLToPath drops that slash and gives a native path on both.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEBVIEW_SRC = join(ROOT, "packages/webview/src");

// ────────────────────────────────────────────────────────────────────────────
// 4 个路由实例：host 处理注册点（webview→host 方向）
// ────────────────────────────────────────────────────────────────────────────
const HOST_FILES = {
  vscode_chat: {
    path: join(ROOT, "packages/vscode/src/session/messageHandler.ts"),
    label: /^\s*case "/,
  },
  vscode_settings: {
    path: join(ROOT, "packages/vscode/src/session/messageHandler.ts"),
    label: /^\s*case "/,
  },
  desktop: {
    path: join(ROOT, "packages/desktop/src/main/desktopHost.ts"),
    label: /^\s*case "/,
  },
  jetbrains: {
    path: join(
      ROOT,
      "packages/jetbrains/src/main/kotlin/com/wave/jetbrains/session/MessageHandler.kt",
    ),
    label: /^\s*"[A-Za-z][A-Za-z0-9_]*" ->/,
  },
};

/**
 * 已确认的 host 侧 legacy/dead case —— webview 当前永不发送但仍注册在路由里。
 * 保留原因两类：①历史遗留（插件旧协议 deleteQueuedMessage/enablePlugin/
 * disablePlugin、settings 旧请求 getHooksConfig/getMcpConfig）②宿主主动发起
 * （getAuthStatus/getWorkflowRuns/listSessions 由 host 在 webviewReady 等时机
 * 自调、desktopPreviewState 旧协议）。新出现的 host-only case 必须补进此表，
 * 否则审计红（见文件头「标准流程」）。
 */
const LEGACY_HOST_CASES = {
  vscode_chat: new Set([
    "deleteQueuedMessage", // 历史遗留：webview 已改用 deleteQueuedMessageById
    "getAuthStatus", // 宿主主动发起：webviewReady 后 host 自查登录态
    "getWorkflowRuns", // 宿主主动发起 / 轮询
    "listSessions", // 宿主主动发起：聊天面板初始化时 host 拉会话列表
  ]),
  vscode_settings: new Set([
    "getHooksConfig", // 历史遗留 settings 请求（现走 getHooksByScope）
    "getMcpConfig", // 历史遗留 settings 请求（现走 getMcpServers）
  ]),
  desktop: new Set([
    "deleteQueuedMessage", // 历史遗留，同 vscode_chat
    "desktopPreviewState", // 历史遗留：预览面板旧协议（webview 现用 desktopPanelState）
    "enablePlugin", // 历史遗留，同 vscode_chat
    "disablePlugin", // 同上
    "getAuthStatus", // 宿主主动发起，同 vscode_chat
    "getHooksConfig", // 历史遗留，同 vscode_settings
    "getMcpConfig", // 历史遗留，同 vscode_settings
    "getWorkflowRuns", // 宿主主动发起，同 vscode_chat
  ]),
  jetbrains: new Set([
    "deleteQueuedMessage", // 历史遗留，同 vscode_chat
    "enablePlugin", // 历史遗留，同 vscode_chat
    "disablePlugin", // 同上
    "getAuthStatus", // 宿主主动发起：webviewReady 自查登录态
    "getHooksConfig", // 历史遗留，同 vscode_settings
    "getMcpConfig", // 历史遗留，同 vscode_settings
    "getWorkflowRuns", // 宿主主动发起
    "listSessions", // 宿主主动发起，同 vscode_chat
  ]),
};

/**
 * 桌面专属命令（webview 在插件端绝不发送，只要求 desktop 注册）。
 * 分两类：desktop* 前缀自动命中 + 少数非前缀但同样 isDesktop 门控的。
 */
const DESKTOP_GATED_NON_PREFIX = new Set([
  "newSession", // ChatApp.handleDesktopNewSession（插件端头部的「新对话」= clearChat）
  "setThemeSource", // 设置页主题行仅 desktop 有 UI
  "setUpdateChannel", // 设置页更新通道行仅 desktop 有 UI（#2107；插件端无 updateChannel 字段恒 stable 不渲染）
  "setNotificationSettings", // 设置页「桌面端设置」系统通知分组（等级/提示音）仅 desktop 有 UI（desktop-notifications.md 故事 3）
  "setKeepAwakeSettings", // 设置页「桌面端设置」保活三开关仅 desktop 有 UI（desktop-keep-awake.md 故事 1）
  "toastAction", // UpdateToast 仅 desktop 推送
]);

/**
 * 手机页专属命令（webview 在 `window.waveRemotePage === true` 时才会发送）。
 * 它们的宿主路由是**第五个**：`packages/webview/remote/shim.js` —— 同一份 webview
 * 代码在浏览器里跑，命令由 shim 接到并转成中继 RPC。三个本地宿主永远收不到，所以
 * 不要求它们注册；反过来要求 shim 里有 `case "X":`（漏了就是「点上去没反应」那个
 * 静默失败，正是本脚本存在的理由）。
 *
 * 门禁依据必须是能力位而不是「有没有 waveHostType」：插件端的 waveHostType 也是空
 * 的（见 packages/webview/src/types/index.ts 的 window.waveRemotePage 注释）。
 */
const REMOTE_PAGE_GATED = new Set([
  "openMachinePicker", // MoreMenu「切换电脑」：更多菜单第一项（spec remote/remote-machine.md「机器列表与切换」场景 5）
  // 新会话命令族（RemoteNewSessionDialog，spec remote/remote-web.md「Web 端也能
  // 发起新会话」）：目录列表 / 分支列表 / 创建，shim 转中继 listDirectories /
  // listGitBranches / (createWorktree +) initialize。
  "newSessionListDirs",
  "newSessionListBranches",
  "newSessionCreate",
  // 机器侧最近打开的工作目录（spec core/recent-workdirs.md）：弹窗每打开一次
  // 问一次，shim 转中继 getRecentWorkdirs。只有手机页需要它——桌面端的最近目录
  // 走它自己的宿主链路，不经 webview→host 这条通道。
  "getRecentWorkdirs",
  // Web Push 通知开关（spec remote/remote-pwa.md「锁屏也能知道」）：读状态 / 开启 /
  // 关闭，shim 转中继 push/public-key 与 push/subscriptions 三个端点。只有手
  // 机页有这套 UI（浏览器 Service Worker + 通知权限），三个本地宿主没有对应物。
  "getPushState",
  "enablePushNotifications",
  "disablePushNotifications",
  // 会话列表的行级动作（spec remote/remote-web.md「手机端的会话列表与删除」）：删除
  // 一条会话（shim 转 destroy，可选连带删工作树）、删除确认前按需读工作树改动。
  // 桌面端有等价动作但走另一套命令（desktopDeleteSession 等），页面这边只有
  // 手机页这一条链。
  "deleteSession",
  "getSessionWorktreeChanges",
  // 打开「会话」列表时对齐一拍（spec remote/remote-web.md 同故事场景 15）：列表只
  // 随快照下发，这一条让 shim 重读会话注册表后重发 `updateSessions`，否则「新建完
  // 又发了第一条消息」的那一行一直停在「新对话」。插件端与桌面端的列表由各自的
  // 宿主链路更新，收不到这条命令。
  "refreshSessionList",
  // 点消息里的图片路径看原图（spec remote/remote-web.md「点消息里的图片路径看原
  // 图」）：页面没有文件系统、图片字节也在过中继前被剥掉了，看图只能向宿主要
  // ——shim 转中继 getImagePreview，宿主读盘 + 判型 + 压进单帧预算后回图。三个
  // 本地宿主都用它们各自的通道（桌面端文件面板 / 插件端的 previewImage），收不到
  // 这条命令。
  "getImagePreview",
  // 点消息里的文件路径看内容（spec remote/remote-web.md「点消息里的文件路径看内
  // 容」）：与取图同一条按需读取通道的第二条，判型换成「读出来是不是文本」。同样
  // 只有手机页会发——三个本地宿主各有自己的 openFile / 预览链路。
  "getTextPreview",
  // `/resume`：接着磁盘上的历史会话聊（spec remote/remote-web.md「手机端也能接着
  // 磁盘上的历史会话聊」）。读 = shim 转中继 listAllSessions（host 级，带 limit 截
  // 到帧预算内）；写 = shim 转中继 initialize + restoreSessionId（在机器上新建一条
  // 会话并从那份历史恢复，不替换任何已有会话）。三个本地宿主各自有 `/resume`，
  // 但走的是它们自己的命令（desktopListResumeSessions / 头部弹窗），不经这条通道。
  "listResumeSessions",
  "resumeDiskSession",
  // 聚焦视图的持久默认（spec ui/focus-view.md 场景 1）：手机页没有设置页，「更多」
  // 菜单那一行就是它的设置入口，shim 转中继 getViewMode（随 setInitialState 的
  // `viewMode` 字段下发）/ setViewMode。三个本地宿主有设置页，走 `updateConfiguration`
  // 那条通道，永远收不到这条命令。
  "setViewMode",
]);

/** 第五个路由实例：手机页 shim 的 case 注册集合。 */
const REMOTE_PAGE_SHIM = join(ROOT, "packages/webview/remote/shim.js");

/**
 * 按发送表面划分时无法从文件路径推出的特例命令 → 显式路由要求（覆盖推导）。
 * 推导规则默认：有 chat 发送方 → 要求 vscode_chat + jetbrains；有 settings
 * 发送方 → 要求 vscode_settings + jetbrains；非 gated 非 plugin-host-only → 要求 desktop。
 * 下面这些命令的发送方文件路径归类会失真（desktop 全页设置/插件端 tab 差异、
 * ChatApp 双角色、host 层拦截等），逐一显式修正。
 */
const SPECIFIC_REQUIREMENTS = {
  // settings tab（settings-preview-entry bundle）专用，仅插件端有该外壳：
  // desktop 全页设置不用 postMessage 关自己/预填（内部 state/prop 直达）。
  closeSettings: { vscode_settings: true, jetbrains: true },
  prefillPrompt: { vscode_settings: true, jetbrains: true },
  // settingsReady 在 vscode 由 chatProvider 面板监听层拦截（messageHandler.ts
  // switch 之外）触发 settingsState 重发；JB 用 JCEF onLoadEnd 补偿、desktop 无
  // 该 entry，均不需要路由 case。
  settingsReady: { vscode_settings: true },
  // 插件端 chat 外壳点「设置」→ postMessage openSettings 让 host 开编辑器区
  // settings tab；desktop 全页设置是内部 state 切换，不发消息。
  openSettings: { vscode_chat: true, jetbrains: true },
  // clearChat：/clear 拦截与 ChatHeader「新建对话」按钮仅插件端可达——桌面端
  // /clear 已于 2026-09-05 整端移除（ChatApp 拦截加 !isDesktop 门控、ChatHeader
  // 新建对话按钮桌面端 hideSessionButtons 隐藏），不再要求 desktop 注册。
  clearChat: { vscode_chat: true, jetbrains: true },
};

/**
 * 在 host 路由 switch/when 之外拦截处理的命令（处理点不在 HOST_FILES 扫的注册
 * 集合内，但命令确实被 host 消费）——纳入对应路由的「已处理」集合。
 */
const HANDLED_OFF_SWITCH = {
  vscode_settings: new Set([
    // settings-preview-entry 挂载后报 settingsReady → chatProvider.ts 面板消息
    // 监听器（约 :113）拦截并重发缓存的 settingsState，不落入 handleSettingsMessage。
    "settingsReady",
  ]),
};

/**
 * 手机页（第五个宿主）**收得到但没人接**的命令 —— 3c 断言的豁免表，按原因分组。
 *
 * 3c 的口径：webview 在非桌面宿主会发的命令，shim 必须二选一 —— 有 `case`（真的
 * 转中继）或登记在 shim 的 `UNSUPPORTED_NO_REPLY`（明确「这一端没有」，静默丢弃）。
 * 两条都不占就落到 `default:`，把「这个操作在 Web 端还没有接通：X」贴到屏幕顶上。
 * 断言是 2026-11-18 补的（#2950 B1 的根因：`modPromptEdit` 每次编辑都无条件发，
 * 而 shim 没接、审计又查不到第五宿主）。**补的时候只修了那一条**，其余按当时的
 * 实测结论登记在这里，没有再往下改（详见 #2950 审计报告）：
 *
 *   - 前四组是静态扫描的**误报**（发送点自身有门控，脚本看不出来），
 *   - 最后一组是**真老账**：手机页真会发，只是本期不修。
 *
 * 新命令落进 `default:` 时不要顺手往这里塞 —— 先判断它在手机页到底可不可达：
 * 可达就得给 shim 一个说法（转中继或静默），不可达才归到上面那几组里。
 */
const REMOTE_PAGE_UNREACHABLE = [
  {
    reason:
      "回执类：只在收到同族的宿主消息后才发，而手机页收不到那族消息（mods 一期只做桌面端）",
    commands: [
      "modCopyResult",
      "modPromptFillResult",
      "modPromptReadResult",
      "modPromptSuggestResult",
    ],
  },
  {
    reason:
      "桌面全页设置 / 插件端设置页外壳专属：手机页没有设置页（ChatApp 的 settingsPage 只在 isDesktop 时渲染）",
    commands: [
      "getAgentsContent",
      "getConfiguration",
      "getProjectSettings",
      "setAgentsContent",
      "setBuiltinPluginEnabled",
      "updateConfiguration",
    ],
  },
  {
    reason:
      "发送点被宿主能力判断挡住：手机页不渲染设置入口（MoreMenu）/ 没有编辑器上下文（isIdeContextAvailable）",
    commands: ["openSettings", "requestIdeContext"],
  },
  {
    reason:
      "发送点被 !isRemotePage 的宿主本地命令拦截挡住（/reload-plugins、/plan 在手机页不拦截）",
    commands: ["planCommand", "reloadPlugins"],
  },
  {
    reason:
      "老账（真可达、本期未修）：手机页上传/粘贴被拒时这条错误消息没人接，用户看到的是「还没有接通」红条而不是原因",
    commands: ["showError"],
  },
];

// ────────────────────────────────────────────────────────────────────────────
// 工具：剥注释（保留字符串与代码，仅把注释替换成空白，行号对齐便于报错）
// ────────────────────────────────────────────────────────────────────────────
function stripComments(src) {
  let out = "";
  let state = "code";
  let quote = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        i++;
      } else if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        i++;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        state = "str";
        quote = ch;
        out += ch;
      } else {
        out += ch;
      }
    } else if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += ch;
      } else out += " ";
    } else if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i++;
      } else out += ch === "\n" ? "\n" : " ";
    } else {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[i + 1];
        i++;
      } else if (ch === quote) {
        state = "code";
        quote = "";
      }
    }
  }
  return out;
}

const CMD_RE = /["']?command["']?\s*:\s*"([A-Za-z][A-Za-z0-9_]*)"/g;
const HAS_SEND_RE = /postToHost\s*\(|postMessage\s*\(|requestPreview\s*[<(]/;
const SEND_CALL_RE =
  /vscode\??\.postMessage\s*\(|postToHost\s*\(|requestPreview\s*[<(]/;

// ────────────────────────────────────────────────────────────────────────────
// 1) 提取 webview 发送面：cmd → 发送文件集合
// ────────────────────────────────────────────────────────────────────────────
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (
      /\.(ts|tsx)$/.test(name) &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".test.tsx")
    )
      out.push(p);
  }
  return out;
}

/** 发送文件按渲染外壳归类：settings 外壳 / desktop 专属外壳 / 其余（chat 系）。 */
function surfaceOf(file) {
  const rel = relative(WEBVIEW_SRC, file);
  const base = rel.split(/[\\/]/).pop();
  if (
    base === "settings-preview-entry.tsx" ||
    /^Settings[A-Za-z0-9]*\.tsx$/.test(base)
  )
    return "settings";
  if (
    base.startsWith("Desktop") ||
    base.endsWith("Pane.tsx") ||
    base.startsWith("Panel") ||
    /^BackgroundTaskManager\.tsx$/.test(base)
  ) {
    return "chrome";
  }
  return "chat";
}

function collectWebviewCommands() {
  const senderByCmd = new Map(); // cmd -> Set(relpath)
  const filesWithSends = [];
  for (const file of walk(WEBVIEW_SRC)) {
    const text = stripComments(readFileSync(file, "utf8"));
    if (!HAS_SEND_RE.test(text)) continue; // 无发送语义的文件直接跳过
    const rel = relative(WEBVIEW_SRC, file);
    const cmds = [...text.matchAll(CMD_RE)].map((m) => m[1]);
    if (!cmds.length) continue;
    // 反推自检：有 command 字面量但文件里没有任何发送调用 → 扫描假设被破坏。
    if (!SEND_CALL_RE.test(text)) {
      console.error(
        `  ! 文件 ${rel} 含 command 字面量但未发现 postMessage/postToHost 调用（请人工核查）`,
      );
      process.exitCode = 1;
    }
    filesWithSends.push(rel);
    for (const c of new Set(cmds)) {
      if (!senderByCmd.has(c)) senderByCmd.set(c, new Set());
      senderByCmd.get(c).add(rel);
    }
  }
  return { senderByCmd, filesWithSends };
}

// ────────────────────────────────────────────────────────────────────────────
// 2) 提取 4 个路由实例的注册集合
// ────────────────────────────────────────────────────────────────────────────
function collectHostCases() {
  const result = {};
  const vscode = readFileSync(HOST_FILES.vscode_chat.path, "utf8").split("\n");
  // vscode 单文件双路由：handleSettingsMessage(479) 之前的 case 归 chat 路由。
  const settingsMarker = vscode.findIndex((l) =>
    /public async handleSettingsMessage/.test(l),
  );
  const chatSet = new Set();
  const settingsSet = new Set();
  vscode.forEach((line, idx) => {
    const m = line.match(/^\s*case "([A-Za-z][A-Za-z0-9_]*)":/);
    if (!m) return;
    (idx < settingsMarker ? chatSet : settingsSet).add(m[1]);
  });
  result.vscode_chat = chatSet;
  result.vscode_settings = settingsSet;

  const desktop = new Set();
  for (const line of readFileSync(HOST_FILES.desktop.path, "utf8").split(
    "\n",
  )) {
    const m = line.match(/^\s*case "([A-Za-z][A-Za-z0-9_]*)":/);
    if (m) desktop.add(m[1]);
  }
  result.desktop = desktop;

  const jb = new Set();
  for (const line of readFileSync(HOST_FILES.jetbrains.path, "utf8").split(
    "\n",
  )) {
    const m = line.match(/^\s*"([A-Za-z][A-Za-z0-9_]*)"\s*->/);
    if (m) jb.add(m[1]);
  }
  result.jetbrains = jb;

  // 「第五个路由」：手机页 shim（见 REMOTE_PAGE_GATED）。只扫 handleCommand 这一个
  // switch 的函数体——shim 里另一个 switch 是 host→page 的翻译表（deliver），那些名字
  // 是 RPC 方法而不是 webview 发的命令，混进来会让本表失去意义。函数体按缩进界定：
  // 函数在 IIFE 内，收尾那行正好是两空格缩进的 `}`。
  const remotePage = new Set();
  const shimLines = readFileSync(REMOTE_PAGE_SHIM, "utf8").split("\n");
  const handleCommandAt = shimLines.findIndex((line) =>
    line.startsWith("  function handleCommand("),
  );
  if (handleCommandAt === -1) {
    console.error(
      `  ! ${REMOTE_PAGE_SHIM.replace(ROOT, "")} 里找不到 handleCommand，手机页路由的要求无法核对`,
    );
    process.exitCode = 1;
  } else {
    for (let i = handleCommandAt + 1; i < shimLines.length; i++) {
      if (shimLines[i] === "  }") break;
      const m = shimLines[i].match(/^\s*case "([A-Za-z][A-Za-z0-9_]*)":/);
      if (m) remotePage.add(m[1]);
    }
  }
  result.remote_page = remotePage;
  return result;
}

/**
 * 手机页 shim 的静默表（`UNSUPPORTED_NO_REPLY`）：这些命令 shim 收到后**明确
 * 丢弃、不播报**（「这一端本来就没有这个东西」）。3c 把它与 `case` 一起算作
 * 「shim 对这条命令有说法」。只扫表体，`showStatus` 的文案里也可能出现命令名。
 */
function collectShimSilent() {
  const silent = new Set();
  const shim = stripComments(readFileSync(REMOTE_PAGE_SHIM, "utf8"));
  const start = shim.indexOf("var UNSUPPORTED_NO_REPLY = {");
  const end = shim.indexOf("\n  };", start);
  if (start === -1 || end === -1) {
    console.error(
      `  ! ${REMOTE_PAGE_SHIM.replace(ROOT, "")} 里找不到 UNSUPPORTED_NO_REPLY，手机页静默表无法核对`,
    );
    process.exitCode = 1;
    return silent;
  }
  for (const m of shim
    .slice(start, end)
    .matchAll(/^\s+([A-Za-z][A-Za-z0-9_]*):/gm))
    silent.add(m[1]);
  return silent;
}

// ────────────────────────────────────────────────────────────────────────────
// 3) 断言
// ────────────────────────────────────────────────────────────────────────────
function requiredRoutes(cmd, senderSurfaces) {
  if (cmd.startsWith("desktop") || DESKTOP_GATED_NON_PREFIX.has(cmd)) {
    return ["desktop"]; // 桌面专属：webview 在插件端 从不发送
  }
  if (REMOTE_PAGE_GATED.has(cmd)) {
    return ["remote_page"]; // 手机页专属：只有 shim 那个「路由」会收到
  }
  const spec = SPECIFIC_REQUIREMENTS[cmd];
  if (spec) return Object.keys(spec).filter((r) => spec[r]);

  const routes = new Set();
  if (senderSurfaces.chat.length || senderSurfaces.chrome.length) {
    // chat 系组件在 插件端聊天 webview 里运行（vscode chat 路由 / jb）。
    routes.add("vscode_chat");
    routes.add("jetbrains");
  }
  if (senderSurfaces.settings.length) {
    // Settings*View 在 plugin host settings tab 外壳里运行（vscode settings 路由 / jb）。
    routes.add("vscode_settings");
    routes.add("jetbrains");
  }
  // desktop：单路由覆盖 chat 全页设置 + 所有组件（除非命令在 desktop 外壳不发）。
  if (cmd !== "openSettings") routes.add("desktop");
  return [...routes];
}

const problems = [];
let checked = 0;

/** 路由实例的注册点文件（手机页那个不在 HOST_FILES 里，见 REMOTE_PAGE_GATED）。 */
function routePath(route) {
  return route === "remote_page" ? REMOTE_PAGE_SHIM : HOST_FILES[route].path;
}

function check(hostCases, cmd, routes, senderByCmd) {
  for (const route of routes) {
    checked++;
    if (!hostCases[route].has(cmd)) {
      problems.push(
        `  [缺失] ${cmd.padEnd(24)} 要求注册在 ${route}，但 ${routePath(route).replace(ROOT, "")} 未处理\n` +
          `         webview 发送方: ${[...senderByCmd.get(cmd)].join(", ")}`,
      );
    }
  }
}

function main() {
  const { senderByCmd } = collectWebviewCommands();
  const hostCases = collectHostCases();
  // switch 外拦截处理的命令并入「已处理」集合（见 HANDLED_OFF_SWITCH 注释）。
  for (const [route, cmds] of Object.entries(HANDLED_OFF_SWITCH)) {
    for (const c of cmds) hostCases[route].add(c);
  }

  // 汇总每个命令的发送表面（去重文件集合）
  const surfacesByCmd = new Map();
  for (const [cmd, files] of senderByCmd) {
    const buckets = { chat: [], settings: [], chrome: [] };
    for (const f of files) buckets[surfaceOf(f)].push(f);
    surfacesByCmd.set(cmd, buckets);
  }

  // 3a) 正向：webview 可达命令 × 必达路由
  for (const [cmd, surfaces] of surfacesByCmd) {
    const routes = requiredRoutes(cmd, surfaces);
    check(hostCases, cmd, routes, senderByCmd);
  }

  // 3b) 反向：host 独有 case（webview 永不发送）必须登记在 LEGACY_HOST_CASES
  const universe = new Set(senderByCmd.keys());
  for (const [route, cases] of Object.entries(hostCases)) {
    // 手机页 shim 不是宿主路由：它的 case 集合只用来核对 REMOTE_PAGE_GATED，
    // 「webview 永不发送」对它不适用（它本来就只收手机页那几条命令）。
    const legacy = LEGACY_HOST_CASES[route];
    if (!legacy) continue;
    for (const c of cases) {
      if (universe.has(c)) continue;
      if (!legacy.has(c)) {
        problems.push(
          `  [死注册] ${route} 处理了 webview 永不发送的命令 "${c}"（${routePath(route).replace(ROOT, "")}）。\n` +
            `         若为宿主主动发起/历史遗留，请登记进脚本 LEGACY_HOST_CASES[${route}]（附注释）；否则删除该 case。`,
        );
      }
    }
  }

  // 3c) 第五个宿主：webview 在非桌面宿主会发的命令，shim 必须有说法
  //
  // 手机页加载的是同一份 bundle（同 entry、同 ChatApp），所以这里「webview 会发」
  // 就等于「手机页会收到」—— 除非发送点自己有门控（静态看不出来，见
  // REMOTE_PAGE_UNREACHABLE）。收得到却没人接 ⇒ 落到 shim 的 `default:` ⇒ 屏幕
  // 顶上贴一条「这个操作在 Web 端还没有接通」（#2950 B1：`modPromptEdit` 每次
  // 编辑都发，手机页敲第一个字就弹，而这个断言当时不存在，所以审计一直绿）。
  //
  // 排除「设置页外壳」：`Settings*View` 只在设置页挂载，手机页没有设置页
  // （ChatApp 的 `settingsPage` 只在 `isDesktop` 时渲染），它的命令进不了 shim。
  const shimSilent = collectShimSilent();
  const unReachable = new Map();
  for (const group of REMOTE_PAGE_UNREACHABLE) {
    for (const c of group.commands) unReachable.set(c, group.reason);
  }
  for (const [cmd, surfaces] of surfacesByCmd) {
    if (cmd.startsWith("desktop") || DESKTOP_GATED_NON_PREFIX.has(cmd))
      continue;
    if (!surfaces.chat.length && !surfaces.chrome.length) continue;
    if (unReachable.has(cmd)) continue;
    if (hostCases.remote_page.has(cmd) || shimSilent.has(cmd)) continue;
    problems.push(
      `  [手机页] ${cmd.padEnd(24)} webview 会无条件发它，但 ${REMOTE_PAGE_SHIM.replace(ROOT, "")}\n` +
        `         既没有 case（转中继），也没登记进 UNSUPPORTED_NO_REPLY（静默丢弃）\n` +
        `         ⇒ 手机上每发一次就在屏幕顶上贴一条「这个操作在 Web 端还没有接通：${cmd}」\n` +
        `         webview 发送方: ${[...senderByCmd.get(cmd)].join(", ")}\n` +
        `         修法：要么给 shim 加 case 转中继，要么加进静默表（附一句为什么这一端没有）；\n` +
        `         确认手机页根本不可达才登记进脚本 REMOTE_PAGE_UNREACHABLE。`,
    );
  }
  // 3c 的反向：豁免表里的条目必须仍然「既没 case 也没静默」且 webview 还在发，
  // 否则那条豁免就是过期注释，删掉它（留着会掩盖后来新接上的 case）。
  for (const [cmd, reason] of unReachable) {
    if (!senderByCmd.has(cmd)) {
      problems.push(
        `  [过期豁免] REMOTE_PAGE_UNREACHABLE 登记了 webview 已不再发送的命令 "${cmd}"（${reason}）。请删掉该条目。`,
      );
    } else if (hostCases.remote_page.has(cmd) || shimSilent.has(cmd)) {
      problems.push(
        `  [过期豁免] REMOTE_PAGE_UNREACHABLE 登记了 "${cmd}"，但 shim 已经接住了它（case 或静默表）。请删掉该条目。`,
      );
    }
  }

  // 汇报
  console.log(
    `webview→host 命令审计（${universe.size} 条 webview 发送命令，${checked} 条路由要求）`,
  );
  if (problems.length) {
    console.log(
      `\n✗ 发现 ${problems.length} 处路由漏接 / 死注册 / 手机页无说法：\n`,
    );
    console.log([...new Set(problems)].join("\n"));
    process.exit(1);
  }
  console.log(
    "✓ 4 个路由实例（vscode_chat / vscode_settings / desktop / jetbrains）覆盖完整",
  );
  if (REMOTE_PAGE_GATED.size) {
    console.log(
      `✓ 手机页专属命令（${[...REMOTE_PAGE_GATED].join(" / ")}）已在 shim 注册`,
    );
  }
  console.log("✓ host 独有 case 全部登记在 legacy 豁免清单");
  console.log(
    `✓ 手机页（shim）对 webview 会发的命令都有说法（case / 静默表 / ${unReachable.size} 条已核对不可达）`,
  );
}

main();
