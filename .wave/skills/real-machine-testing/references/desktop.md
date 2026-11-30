# 桌面端：realhost、造现场与断言锚

## 人工跑 dev（不动用户已装的那份）

```sh
cd packages/desktop && pnpm run run        # = compile + scripts/dev.mjs（electron . --no-sandbox）
WAVE_CLI_PATH=/path/to/repo/packages/code/bin/wave-code.js pnpm run run   # 用工作区 CLI，跳过拷 CLI + 装 rg
```

非打包态 userData 是 `appData/wave-desktop-dev`（`src/main/index.ts`），与已安装版 `CodeWave IDE` 并存互不干扰；单实例锁按 userData 作用域，所以两份能同时开。

`packages/desktop/node_modules/electron/dist/` 空着（pnpm 不跑该包 postinstall）就 `cd` 进去跑 `node install.js`。

## realhost 套件：真主进程 + 真 CLI，模型走假 server

**协议链路这一层该用假模型 server**：它验的是「宿主 ↔ CLI 协议」，需要响应可断言、也不想每次跑都烧真调用。其余真机层一律连真服务端（换服务端时 `WAVE_SERVER_URL` + 对应登录态，见 `environment.md`）；要在 realhost 里验真模型，把 harness 里的 `WAVE_API_KEY`/`WAVE_BASE_URL` 换成 `WAVE_SERVER_URL` + 真 `auth.json` 即可，但那就失去了确定性。

```sh
pnpm build                                # 必须先全量构建：套件驱动 bin/wave-code.js → dist/bundle/wave.mjs
pnpm -F wave-desktop run test:realhost    # 5 个文件，120s/hook，fileParallelism: false
pnpm -F wave-desktop test                 # 单测 + realhost 两层一起跑（vitest projects）
```

harness（`packages/desktop/tests/integration/realHostHarness.ts`）替你把环境都做好了：每次用例前重建两个工作区、`HOME`/`USERPROFILE` 指向一次性目录、`WAVE_CLI_PATH` 指向工作区 CLI、`DISABLE_LOGGER_IO=true`，并起一个 **OpenAI 兼容的假 `/chat/completions` SSE server**，用 `WAVE_API_KEY` / `WAVE_BASE_URL` / `WAVE_MODEL` 把 CLI 指过去。

**要复现「只有真会话才出现」的缺陷时，抄这套 harness 比自己搭快**：真 host ↔ 真 stdio 子进程 ↔ 假模型。它也能反过来当「假模型驱动真 UI」的夹具。Electron 外壳是 stub（`tests/__mocks__/electron.ts`），所以它验证不到渲染与打包产物；要验 UI 请用 `/run-desktop` 或下面的 §a/§b。

## 要「起真窗口点界面截图」→ `/run-desktop`

别在这里手搓探针：`packages/desktop/.wave/skills/run-desktop/` 已经用 Playwright `_electron` 封好了启动、截图（`ss`）、点击/填字/按键、选择器调试（`text` / `eval`），构建顺序、`ELECTRON_RUN_AS_NODE`、dev profile 与 `--fresh`、陈旧会话会自己从列表消失这些坑也都写在它的 SKILL.md 里。它用的是这台机器的**真凭证与真 profile**：只验 UI 时别发消息。

下面三件是它没封、所以仍归本文件的。

### a. 假模型 + 干净凭证：两条实测互相冲突

要让「点发送 → 真走完一轮 → 回复出现在界面上」离线、确定地可断言：起一个 OpenAI 兼容的假 SSE server（`realHostHarness.ts` 的 `startFakeModelServer()` 约 40 行：`http.createServer` → `text/event-stream` → `data: {...}\n\n` → `data: [DONE]`），再把 `WAVE_API_KEY` / `WAVE_BASE_URL` / `WAVE_MODEL` / `WAVE_FAST_MODEL` / `WAVE_CLI_PATH` 塞进 Electron 的 env —— `StdioClient` 起 CLI 时是 `{ ...process.env, ...env }`，这些会继续传给 `wave --stdio`，回复文案自己指定。

前提是 CLI 别读到真实登录态：`auth.json` 存在时网关直连配置整段失效（`environment.md`），假 server 就不生效。清掉它只有假 HOME 一条路，而这条路有两条**互相打架**的实测：

- 2026-11-20 的探针：`HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA` 全指到临时目录，**并且先建好 `<fake>/AppData/Roaming`、`<fake>/AppData/Local`**，窗口能起；
- 2026-11-30 的 `run-desktop`：覆盖后启动直接 `Failed to get 'appData' path`，并注明「把基目录先建出来也没用」。

两者没被裁决过。顺序建议反过来试：先 `run-desktop --fresh`（不动 HOME，最省事），确实需要假 server 时再按第一条建假 HOME + 预建两个子目录；起不来就看 launch 日志里是不是 `Failed to get 'appData' path` —— 是就先补目录，**别去查代码**。

### b. 原生选目录弹窗：唯一的替身

Playwright 点不到 OS 级对话框（`dialog.showOpenDialog`），只能从主进程顶掉：

```js
await app.evaluate(({ dialog }, dir) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
}, targetDir);
```

**只有弹窗本身是替身**，它之后那段（校验是不是目录、同目录短路、spawn、写「最近目录」、切分屏）全真跑 —— 所以要验的正是弹窗之后的链路，这不算假过验收。

### c. 造现场的两个坑

- **「最近目录」有两份真相**：真正的是 `~/.wave/recent-workdirs.json`（`{ "dirs": [...] }`，MRU，`dirs[0]` 最新）；桌面 store（`<userData>/wave-desktop.json`）里的 `recentWorkdirs` 只是回退缓存，**开机后会被机器那份整体覆盖**。要模拟「最近目录里有一份已被删的」，**两份都要种**；只种 store 的话第一轮之后它就被清空，下一次「新对话」退到「请选择工作目录」空白态 —— 看着像实现 bug，其实是现场造假。
- **会话索引数组是登记顺序，不是 MRU**：判「新建了一场会话」要用 sessionId 集合差（`sessions.find(s => !idsBefore.has(s.sessionId))`），`sessions[0]` 是**最早**登记的那条。

## 断言锚（webview 侧）

| 用途                                   | 选择器                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| 新对话按钮                             | `[data-testid="desktop-new-session"]`                                                         |
| 输入框（contentEditable，非 textarea） | `[data-testid="message-input"]`，用 `click()` + `keyboard.type()` + `keyboard.press("Enter")` |
| 当前工作目录                           | `[data-testid="desktop-workdir"]` 的 `title` 属性 = 完整路径（只在**新会话态**渲染）          |
| 目录缺失恢复提示                       | `session-folder-recovery` / `-path` / `-choose` / `-delete`                                   |
| 侧边栏会话行                           | `desktop-session-main-<sessionId>`                                                            |
| toast                                  | `[data-testid="toast"]`（会自己消失，起 100~150ms 轮询把文案累积进 Set 再判）                 |

补充：**恢复进来的历史会话不是「新会话态」**，输入框下方没有 `desktop-workdir`，目录归属只能看会话索引 `workdir`、`~/.wave/projects/<encoded>/*.jsonl`、以及宿主 toast（如「会话已移到 …，已复制 N 个文件」）。恢复提示要等宿主重推状态才出现，触发手段是 `page.reload()`（webview 重新 ready）。

## 没验过的（别当已验）

| 项                                           | 状态                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| 原生弹窗的 `properties`（沙箱 / macOS 行为） | **未验证**：Windows 上弹窗被替身绕过，参数语义没被真弹窗检验           |
| macOS / Linux 的真窗口                       | **未验证**：只在 Windows 真机跑过（Linux 图形会话见 `environment.md`） |
| 远端 SSH 主机分支                            | **未验证**：要一台真 SSH 机器                                          |
| 多分屏 / 托盘 / 深链 / 打包产物              | **未验证**：只跑过单分屏主窗口                                         |

## 收尾

- 探针脚本**别**放在自己 `rmSync` 的目录里：Windows 上删正在运行的脚本所在目录会 `EPERM`。脚本放父目录、数据放 `<父>/run`。
- 结束前 `app.close()`，再确认没有残留 `electron` 进程；**别碰**用户正在跑的 `CodeWave IDE`（不同 userData，本来就互不影响）。
