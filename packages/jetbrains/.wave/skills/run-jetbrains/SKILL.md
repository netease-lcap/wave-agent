---
name: run-jetbrains
description: 跑起、驱动并截图 CodeWave IDE 的 JetBrains 插件——Starter 起真 IntelliJ（IC 2024.2）装本插件，打开 Wave 工具窗口，等 JCEF 里的 webview 渲染出来再截图。改到 JB 侧的工具窗口、JCEF 页面、动作、CLI 会话时用它：build、run the plugin、launch IntelliJ、drive the IDE、screenshot the tool window。
---

# 跑起来：JetBrains 插件（`packages/jetbrains`）

插件用 JCEF 装共享 webview（`packages/webview/dist` 同步进 `src/main/resources/webview`），跟 CLI 走 stdio。

驱动不是 Playwright 那套：真正的入口是 JetBrains 自家的 **Starter + Driver**（`intellijPlatformTesting.testIdeUi`）。harness 是 `src/integrationTest/kotlin/com/wave/jetbrains/panel/ChatPanelRealIdeTest.kt` —— 它起一个真 IC 2024.2、装上构建出来的插件、打开 Wave 工具窗口、等输入框出现、截图。一次跑零计费：不发消息、不调模型。

## Build

```bash
pnpm jb:build
```

= 建 webview 产物 + `prepareSandbox` + 出 `build/distributions/wave-jetbrains-<version>.zip`。第一次跑会下载 IC 2024.2（`~/.gradle` 与 `.intellijPlatform/` 里，之后复用）；改了 `packages/webview/src` 就必须重跑，否则插件里装的是旧 webview——这是本套件最常见的假红。

## Run（agent 路径）

```bash
S="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-jetbrains-shots"
mkdir -p "$S"
WAVE_E2E_SHOT_DIR="$S" pnpm jb:test:ui -- --tests "*ChatPanelRealIdeTest*"
```

跑完 $S 下会有 `01-panel.png`（输入框一出现就抓）和 `02-panel-settled.png`（再过 3 秒）。**看不了图就等于没验——用 Read 读那两张 png。** 这次实测两张都是「真 IDE 窗口 + 我们的 webview 欢迎页」，说明窗口置顶那手生效了。

测试自己的 stdout（`[run-jetbrains] webview ready, dom=79777 chars` 这类）**不进 Gradle 的控制台输出**，在 `packages/jetbrains/build/test-results/integrationTest/TEST-*.xml` 的 `system-out` 里：`grep -a "run-jetbrains" 那个 xml`。

几个要点：

- `WAVE_E2E_SHOT_DIR` 不设就不截图，断言照跑；抓图失败也不让测试红（截图是给人看的，不是断言）。
- `--tests` 只是缩小范围；不带就是整个 `integrationTest`（补全 / next-edit / `@终端` 三套，都会真调模型，慢且计费）。
- Gradle 在这个 worktree 里第一次跑要 10 分钟上下（配置 + 冷启 IDE）；之后有 configuration cache 会快一些。

## 人类路径

```bash
pnpm jb:run
```

= 建 webview + `runIde`，起一个装了本插件的沙箱 IDE（`.intellijPlatform/sandbox/`），手动点即可。它没有项目路径参数，所以按平台自己的「最近项目」记录打开（没有就落在欢迎页）。

## 坑（都踩过）

- **webview 没重建 = 假红**：`packages/webview/dist` 陈旧时插件装的是旧页面，命令/选择器怎么都对不上。先 `pnpm jb:build`（或至少 `pnpm -F wave-webview build`）。
- **JCEF 要预留 JS query 池**：驱动通过 `JBCefJSQuery` 跟页面说话，query slot 必须在浏览器创建**之前**预留。harness 里已经加了 `applyVMOptionsPatch { addSystemProperty("ide.browser.jcef.jsQueryPoolSize", 100) }`；不加的话每次 `findElement` 都会在 IDE 侧抛 `IllegalStateException`，回给驱动只是 "Error on remote driver call"。
- **选择器必须是 XPath**：`JCefUI.findElements` 走 `document.evaluate`，写 CSS 选择器会在浏览器里抛错、表现成空结果。
- **DOM 点击之后要 `jcef { setFocus() }`**：只点 DOM 不会把 Swing 焦点移进 JCEF 画布，接着敲的键会掉到别处。
- **截图会被别的窗口盖住**：Robot 抓的是屏幕像素，被盖住就只能拍到盖住它的那个。harness 的做法是「从本进程的 `Frame.getFrames()` 里挑面积最大的那个（IDE 主窗口）→ `isAlwaysOnTop = true` + `toFront()` + `requestFocus()` → 只抓这个窗口的 rect → 抓完复位置顶」。只 `requestFocus()` 不够（实测两次抓回来的都是用户自己的窗口），置顶才是硬保证。
- **截图里会出现你自己的真实会话**：这套不隔离 HOME，测试 IDE 读的就是你的 `~/.wave`，所以侧栏会话列表是真实的那几条。要干净画面就先 `pnpm jb:build` 并在假 HOME 下跑（见 `real-machine-testing` 的 `references/environment.md`）。
- **没有 ImageMagick 也行**：VS Code 那套 `import -window root` 在 Windows 上没有；这里走 Robot，跨平台一致。
- **`pnpm jb:test:ui --` 后面那个 `--tests`** 要带引号（`"*ChatPanelRealIdeTest*"`），否则 shell 先展开。
- **第一次跑别用 `| tail` 看输出**：`pnpm … | tail` 会把 Gradle 的整个进度吞掉（实测只剩 0 字节日志），落文件再 tail。

## Troubleshooting

| 症状                                 | 处理                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `path.to.build.plugin is not set`    | 你不是通过 `integrationTest` 任务跑的；用上面的命令                     |
| `Error on remote driver call`        | 十有八九是 JS query 池没预留（见「坑」第二条）                          |
| 等了 120s 还没等到 `message-input`   | 失败信息里会打印 webview DOM 前 4000 字符，先看页面到底渲染成了什么     |
| 图是别人的窗口                       | 置顶那一手没生效；再跑一次，或先手动把 IDE 窗口点活                     |
| Gradle 卡在 `Calculating task graph` | 第一次跑正常（要解析平台依赖），耐心等；后续有 configuration cache 会快 |

## 分工

- 共享 UI（`packages/webview/src`）的行为与样式 → `/run-remote-page` 或 webview 的 e2e。
- 插件端另外三套真 IDE 套件（补全 / next-edit / `@终端`）→ `pnpm jb:test:ui`（不带 `--tests`），写法与判红口径见 `.wave/skills/real-machine-testing/references/plugin-hosts.md`。
- VS Code 侧 → `/run-vscode`；CLI → `/run-cli`；SDK → `/run-agent-sdk`。
