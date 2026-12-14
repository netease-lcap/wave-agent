---
name: "桌面端分发与更新"
description: "CodeWave IDE 桌面端的分发与升级：内置 CLI 的随包发布与远端同步（按字节判等）、macOS（arm64 + Intel x64 手动旁路）/Windows 打包、自动更新状态与外置 feed、Beta 版通道"
order: 12
---

# 功能规格说明：桌面端分发与更新

> 本规格描述「应用与它的内置 CLI 如何被造出来、送到用户手上、以及在远端保持同一份」。窗口与交互外壳见 [desktop-shell.md](./desktop-shell.md)；更新按钮的界面状态机（S0–S3）见 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机」。

## 用户场景与测试

### 用户故事：内置 CLI 一致保障（本地与远程均按内容字节判定是否同步）（优先级：P2）

作为用户，我希望本地会话始终使用随应用发布的内置 CLI，且连接远程主机时自动检测并**经 ssh 推送本机内置的同一份 CLI** 到远端，使远端运行的代码与本机内置的 `dist/bundle/wave.mjs` 字节一致，以便我始终使用受支持的后端——同步判据是**内容（sha256 字节）而非版本号**：不依赖远端 npm 上 `wave-code` 包的发布进度（GUI 可单独发版而不 bump CLI 的 npm 包号，npm 最新版可能落后于 GUI 内置 CLI，旧机制下会因 `npm install wave-code@<GUI版本>` 404 而失效），且只比较版本号会漏掉「版本号未变但代码已更新」的副本（本地 dev 重装、GUI 单独发版都可能带着新字节而版本号未 bump）。

**为什么是这个优先级**：本地 CLI 随应用安装包发布，升级应用即升级 CLI，无需运行期升级；远程主机上的 CLI 由远端 daemon 长期托管且无内置运行时，仍需在连接时保障其与 GUI 内置 CLI 保持同一份代码——内置 CLI 是单文件纯 JS bundle（`dist/bundle/wave.mjs`，esbuild 打成，跨平台），可经本机已建立的 ssh 通道直接推送；**远端不再需要预装 Node.js**：CLI 的运行时也由桌面端准备并一并推送（见下「远端主机无需预装 Node」故事），因为后端/运维客户的远端主机往往没有 Node、也不允许自行安装。若远端副本与内置不一致（哪怕版本号相同）而 daemon 仍运行旧代码，修复与新增功能将永远不生效（例如远程会话运行状态修复），必须同步并重启 daemon。

**独立测试**：在一台未安装 Node.js 的机器上安装应用，验证本地会话直接用内置 CLI 工作；连接全新远程主机或装有与内置不一致 CLI（含「版本号相同但字节不同」的副本）的主机，验证应用经 ssh 推送内置 CLI、远端 daemon 以推送的 CLI 重启；GUI 升级但内置 CLI 字节未变时再连接，验证不推送、daemon 不重启；GUI 单独发版（wave-code 版本号未 bump）但内置字节已变时连接，验证仍推送并重启 daemon。

**验收场景**：

1. **假设**应用已安装，**当**应用启动，**则**本地会话直接使用随应用发布的内置 CLI（`resources/wave-cli/`，其 `package.json` 中的 wave-code 版本与 GUI 版本相互独立，可不同号），不执行任何 npm 安装/升级。
2. **假设**应用升级到新版本，**当**新版本应用启动，**则**本地会话使用新版内置 CLI——运行时 `~/.wave/cli/desktop/` 中 `dist/bundle/wave.mjs` 与内置 `resources/wave-cli/` 的同名文件字节（sha256）不一致时重新复制（仅替换 CLI 文件：`dist/`、入口、`package.json`），字节一致（同版本重装、或 GUI 单独发版未改 CLI）则不复制；旧 CLI 无残留运行，已缓存的运行时依赖（rg/sharp，`node_modules/`）保留、不重复下载。
3. **假设**用户连接远程主机，且远端固定目录 `~/.wave/cli/desktop/` 中 `dist/bundle/wave.mjs` 与本机内置同名文件的字节（sha256）一致，**当**连接建立，**则**直接复用该 CLI 与（可能）正在运行的 daemon，不推送、不重启；**当**远端 CLI 缺失、损坏（内容探针无法读取或算出一致的哈希）或字节与内置不一致（即使 `package.json` 的版本号相同），**则**应用必须把本机内置 CLI（`bin/wave-code.js` + `dist/bundle/wave.mjs` + `package.json`）经 ssh 写入远端临时目录后原子替换到 `~/.wave/cli/desktop/`，再连接/创建该主机的 daemon。
4. **假设**远端 CLI 升级（推送）成功且该主机上**桌面端自己的**旧 daemon 仍在运行（旧 daemon 运行的是升级前的代码），**当**升级完成，**则**应用必须重启它（终止旧 daemon 并启动新 daemon）；终止范围只能是桌面端自己那个实例——桌面端在远端使用**专用 socket** `~/.wave/daemon-desktop.sock`（不占用 CLI 的默认 socket `~/.wave/daemon.sock`），pkill 判据必须同时匹配 `--daemon` 与该 socket 路径，npm 安装的 wave CLI 的 daemon、用户手工起的 `wave daemon` 一律不得被终止或接管（见 [desktop-remote.md](./desktop-remote.md)「远端 daemon 与 CLI 默认 socket 隔离」）；重启后历史会话仍可从远端转录恢复，断线前正在进行的任务终止（与 daemon 退出的既有语义一致，不得出现幽灵「运行中」状态）。
5. **假设**远端 CLI 推送失败（ssh 中断、磁盘错误等），**当**应用检测到失败，**则**必须向用户显示可操作的错误信息与重试提示（下次连接自动重试，不得无限重试）；替换采用「临时目录写入 + 原子 `mv`」且失败不动旧目录，故运行中的旧 daemon 不受影响、可继续使用。
6. **假设**远端主机完全未安装 wave CLI（首次连接），**当**应用连接该主机，**则**必须推送与 GUI 内置 CLI 字节一致的 bundle（推送源与内容=内置 `resources/wave-cli/`，而非远端 npm registry 的 `wave-code` 包）到 `~/.wave/cli/desktop/`，并同时把匹配远端平台的 Node 运行时推送到 `~/.wave/runtime/node/` 用它启动 daemon——**与远端有没有 Node.js 无关**（不探测 `node -v`、不使用远端系统 Node，见「远端主机无需预装 Node」故事）；不得要求用户在远端安装 Node.js。
7. **假设**应用升级到新版本但内置 CLI 的 wave-code 版本未变（GUI 单独发版，不 bump CLI），**当**用户连接远程主机，**则**以字节为准：内置 `wave.mjs` 与远端副本字节一致时不推送、不重启 daemon（无增量传输）；字节已变（构建了新的 CLI 代码但未 bump 版本号）时必须推送并重启 daemon——版本号相同不再视为「已满足」。
8. **假设**远端 CLI 已就位但其 grep 依赖 rg（`@vscode/ripgrep` JS 包装 + 平台二进制）缺失（如首次推送后），**当**远端以该 CLI 启动 daemon，**则**由远端 CLI 自己在**启动期**从 npmmirror 下载 rg 到共享 `~/.wave/cli/node_modules/@vscode/`（只需远端出网——运行时已由桌面端推送，与远端系统 Node 无关，**也不再要求远端安装 npm**）；下载失败不阻断 daemon 启动（grep 暂不可用、下次启动重试），CLI 推送本身不受影响（走 ssh、不经 registry）。
9. **假设**远端共享 runtime 目录全新（rg 与 sharp 都需下载，sharp 排在依赖表前面），**当**远端 daemon 启动期自装这两个依赖，**则**两者都装上、marker 记录两者，rg 在该 daemon 进程内立即可用（远端会话的 Grep 正常工作）——不得出现「rg 文件已落盘却报 ripgrep is not available、且该 daemon 生命周期内不自愈」的状态。

---

### 用户故事：远端主机无需预装 Node（优先级：P1）

作为连接受限远程主机的用户，我希望应用把 CLI 的运行时也一并送上去，以便我不必在远端装 Node、也不必为此走 IT 审批。

**为什么是这个优先级**：后端与运维客户的远端主机常常没有 Node，也不允许自行安装——「先把 Node 装好」这个前置条件正是这批客户投诉的根源。而远端主机通常出不了网（隔离网段、无外网出口），所以**必须由桌面端下载、经已有 ssh 通道推送**，而不是让远端自己去取：让远端下载等于把方案建在一个不成立的前提上。CLI 本身不到 4MB，运行时是一份完整 Node（Linux 压缩后约 28–52MB），所以只推一次——marker 的版本与平台命中就不再推。**刻意不做「远端有合格 Node 就用它」的分级**：判断远端 Node 是否真能用得靠探测（`node -v`、登录 shell 的 PATH、容器里 node 在但缺共享库、nvm 装的 node 未进非交互 PATH），每一种误判都会变成一类现场问题；而且远端实际跑在哪个 Node 版本上会因主机而异、不可复现。这与 JB 侧是同一套取舍（见 [stdio-transport.md](../ui/stdio-transport.md)「JB 插件自动获取托管 Node 运行时」）。

**独立测试**：准备一台没有 Node 的 Linux 远端（覆盖 x64 与 arm64 两种架构），从 macOS 桌面端连接，验证首连后远端 `~/.wave/runtime/node/bin/node` 存在、版本为固定版本、daemon 用该运行时启动，且远端全程不需要出网；再连接一台**已有 Node ≥ 22** 的远端，验证行为与上一台完全一致（同样推送运行时并用它启动，不借用远端系统 Node）；断网后清空 `~/.wave/runtime/node/` 再连，验证报出含 URL 与镜像指引的可操作错误、不回退到远端系统 Node；再连一台 musl 容器，验证给出「官方 Node 无 musl 构建」的可操作错误而不是推一个跑不起来的 glibc 运行时。

**验收场景**：

1. **假设**远端主机需要（首次或重新）推送 CLI（**与远端有没有 Node.js、版本多少无关**），**当**应用完成 CLI 推送，**则**必须同时推送一份匹配**远端**（而非本机）平台与架构的 Node 运行时到 `~/.wave/runtime/node/`：macOS 桌面连 Linux 远端、arm64 桌面连 x64 远端，组合都要取对目标包；远端 libc 为 musl 时报「官方 Node 不提供 musl 构建」的可操作错误（官方发行物没有 musl 版本，硬推 glibc 包只会在 exec 阶段崩在 loader 上）。**libc 判定以主机实际使用的 glibc/musl 为准**：主机上额外安装了 musl 工具链（`musl` / `musl-tools` 落下的 `/lib/ld-musl-*.so.1`）不得把 glibc 主机判成 musl。
2. **假设**运行时已就位且其 marker 记录的版本与平台与期望一致，**当**再次连接该主机，**则**不重复推送、不重启 daemon（28–52MB 只在真正需要时才传输）；版本或平台不符（升级了固定运行时版本）时重新推送并重启 daemon（与 CLI 的字节判定各自独立）。
3. **假设**桌面端取不到目标平台的运行时（网络不可达、镜像无该平台包、校验失败），**当**推送流程进行时，**则**必须报可操作错误：失败原因 + 实际请求的完整 URL + `WAVE_NODE_MIRROR` 指引，并停在明确的失败态（不进入半可用）；**不得**回退到远端系统 Node——那等于把「我们验证过的运行时」换成「版本未知、能否执行未知」的一份，正是本故事要消灭的那种状态。
4. **假设**推送到中途失败（ssh 断开、磁盘满），**当**应用检测到失败，**则**必须保证 `~/.wave/runtime/node/` 不出现半成品：写临时目录后原子 `mv` 到位，失败不动旧运行时，运行中的旧 daemon 不受影响，下次连接自动重试。
5. **假设**远端使用推送的运行时，**当** daemon 启动，**则**启动命令必须是 `<远端运行时>/bin/node <远端 CLI>/dist/bundle/wave.mjs --daemon`（显式指定运行时，不依赖 PATH 上的 `node`、不依赖入口的 shebang），daemon 自重启时同样复用自己的 `process.execPath`（此时即该运行时）。

---

### 用户故事：跨平台分发（优先级：P2）

作为团队，我希望 desktop 应用能打包为 macOS（arm64，外加按需手动构建的 Intel x64）和 Windows 安装包，以便覆盖主要用户平台，同时用一条成本最小的旁路照顾极少数仍在用 Intel Mac 的用户。

**为什么是这个优先级**：分发能力决定功能是否能到达用户。Intel Mac 用户极少，不值得为他们把正式产物改成 universal 包（体积翻倍，所有 arm64 用户都要多下载），也不值得把 x64 塞进发版链路（feed、发布台账、release notes 全按单架构假设设计）。因此 x64 是**手动触发的旁路构建**：`workflow_dispatch` 起一次，产物只留在 CI artifact，由需要的人自行下载安装，不占版本号、不进 feed、不生成 Release。

**独立测试**：在 CI 或本地分别打出 macOS arm64 与 Windows 包，安装后验证启动与会话功能；手动触发一次 x64 构建，验证产物为 x64 架构、只出现在 artifact 里（Release / 发布台账无新增），安装后能正常起会话。

**验收场景**：

1. **假设**配置了 electron-builder，**当**执行打包命令，**则**必须生成 macOS arm64 与 Windows 安装产物。
2. **假设**应用依赖 native node 模块，**当**在 macOS 上打包 Windows 产物失败，**则**必须先通过 CI matrix 调研解决，再实现打包流程。
3. **假设**需要一份 Intel Mac 安装包，**当**维护者手动触发 x64 构建 workflow，**则**必须在 macOS runner 上打出 x64 的 `.dmg`（签名 + 公证与 arm64 同一套凭证），产物**只作为 CI artifact 提供下载**——不得上传 GitHub Release、不得提交 codechat 发布台账与 feed，也不得改动 `publish.yml` 现有发布行为。
4. **假设**用户拿到的是 x64 构建，**当**应用运行，**则**内置 CLI、终端等原生能力必须与 arm64 版行为一致（CLI 由 Electron 内置 Node 运行，node-pty 按目标架构加载自身 prebuilds），不得出现「装得上但启动即崩」。

---

### 用户故事：桌面端自动更新（优先级：P1）

作为用户，我希望桌面应用检测到新版本后按我的节奏完成下载与重启安装，以便我无需手动访问下载页面即可获得修复与新功能，也不会在操作中途被强制重启打断。

**为什么是这个优先级**：应用更新是修复与功能到达用户的唯一通道；现状仅「提示 + 给下载 URL」，用户不主动访问下载页就拿不到修复。macOS 签名 + 公证已就绪（ed2d9bf7 + 6f00c44a），自动更新链路可以端到端闭环。企业版用户登录后 serverUrl 已知，更新源（codechat 的 file-center 更新元数据）运行时注入，构建期不写死。**交互承载已裁决（2026-09-03）**：删除 toast 自动下载/重启提醒链路，由账户卡片「更新按钮状态机 S0–S3」（见 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机 S0–S3」故事）全权接管——检查命中即**自动后台下载，下载中不显示任何按钮、不弹任何框**；下载完成后卡片才出现「更新」，点开是带 release notes 的确认框，用户看完再点「立即重启」完成升级。本故事仅约束**更新源 / 分发 / 降级边界**，按钮文案、对话框步骤与状态流转语义不在此重复。

**独立测试**：登录后触发检查，验证「发现更新即在后台静默下载（下载中卡片不出现任何按钮）→ 下载完成卡片出现「更新」（S1）→ 点开确认框看记录再点「立即重启」（S2–S3 复位 + quitAndInstall）」全流程，**无任何下载确认框、也不自动弹框**（按钮语义按 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机 S0–S3」故事断言）；无 serverUrl 时验证不触发任何更新检查（启动自动检查静默、也没有任何手动入口）；下载失败时验证卡片仍无按钮、只记日志（不弹手动下载页 toast），下一次检查自动重试；更新端点故障时验证切换「接收 Beta 版更新」开关触发的重查给「检查更新失败」提示、自动检查（启动与轮询）静默；应用持续运行跨过一个轮询间隔时验证按间隔再次自动触发检查（自动、静默），命中后同样自动开始下载。

**验收场景**：

1. **假设**用户已登录企业版（存在 serverUrl），**当**应用触发更新检查，**则**必须通过 electron-updater 的 generic provider 查询更新元数据——feed 目录按当前 updateChannel 运行时注入：updateChannel=stable（默认）查 `serverUrl/api/downloads/desktop/{mac|win}/`，updateChannel=beta（「接收 Beta 版更新」开启，见下文故事）查 `serverUrl/api/downloads/desktop-beta/{mac|win}/`（均按当前平台区分 mac/win）；不得再查询 GitHub Releases。
2. **假设**用户未登录（无 serverUrl），**当**应用触发更新检查，**则** updateChannel 不生效，且不得执行任何更新检查：不得启动 electron-updater、不得查询 GitHub Releases（2026-09-09 拍板：未登录不查更新——曾有的 GitHub 回退手动提示链路与 checkForUpdate/updateChecker 代码一并删除），启动自动检查保持静默；本地会话与其它功能不受影响。应用内 toast 基建保留（位置/形态与配色路由见 [desktop-settings.md](./desktop-settings.md)「设置页反馈语义」——应用级提示为顶部居中新形态），仅用于信息提示（登录引导、下载完成等），不再承载任何更新发现/下载/重启提醒。
3. **假设**已登录企业版且检查发现新版本，**当**收到 update-available 事件，**则**必须**立即自动开始后台下载**（`autoDownload` 保持 electron-updater 默认开启态，不得显式关闭），且**不得为此推送任何可见状态**——下载中账户卡片个人信息行右侧**不出现按钮**（不显示「正在下载」、无转圈、不占位，S0）。**不得弹任何下载确认框、不得要求用户先点一次才下载**；也不得为此新做 toast（2026-09-03 裁决：账户卡片不提供更新 toast，toast 自动下载链路已删除）。后台静默下载、重启前保留知情与确认的取舍见 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机 S0–S3」故事的产品口径段。
4. **假设**更新已自动开始下载，**当**收到 update-downloaded 事件，**则**必须推送就绪快照（`update = { available: true, version, releaseNotes? }`）——账户卡片个人信息行右侧出现「更新」按钮（S1），**不自动弹任何对话框**；用户点按钮才弹出「重启以完成更新」确认框（S2），点「立即重启」后下发 `desktopUpdateRestart`（S3）。下载过程对用户完全不可见、**不提供取消入口**，状态机在没有用户参与的情况下从「无按钮」走到「就绪」。
5. **假设**更新服务故障（端点不可达 / 元数据解析失败 / 下载失败 / downloadUpdate 抛错），**当**下载失败，**则**必须保持「无按钮」状态（不推送任何可点状态），只记录日志（`updater-error.log`）、**不得弹手动下载页 toast**，等下一次检查（运行期轮询 / 下次启动）自动重试（见 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机 S0–S3」场景 1）；**当**失败发生在已就绪（ready）之后的安装阶段，**则**不得把状态降级（重启时机由用户决定，避免把已就绪更新重置回可下载造成重复下载），仅记录日志；**当**失败发生在尚未发现更新的检查阶段，**则**自动检查（启动与轮询）静默——唯一给用户反馈的路径是场景 6 的「接收 Beta 版更新」开关重查（「检查更新失败，请稍后重试」）。
6. **假设**用户想让应用检查新版本，**当**遍历应用界面（含 `/status` 状态对话框，见 [plugin-updates.md](../editor/plugin-updates.md)「状态对话框不提供手动检查更新入口」），**则**不存在任何手动检查入口——检查只由启动自动检查与运行期轮询（场景 11）发起；宿主保留的「带反馈重查」唯一调用者是设置页「接收 Beta 版更新」开关的即时重查（下文故事场景 3/4）：无更新时按 updateChannel 提示（stable 见「接收 Beta 版更新」场景 5、beta 提示「当前已是最新版本」），失败提示「检查更新失败，请稍后重试」。
7. **假设**已登录企业版且 electron-updater 返回更新信息，**当**更新下载执行，**则**必须使用更新元数据中的真实文件入口下载安装包，不得指向 manifest.json / feed 目录自身。
8. **假设** macOS 上应用运行于不可写位置（如非 /Applications），**当** S3 重启安装无法原地完成，**则**安装失败经 electron-updater error 事件上报，宿主按场景 5 处理（ready 态错误不降级、记录日志），用户仍可稍后再次执行重启安装或经手动渠道获取安装包，不得自动弹窗打断当前工作。
9. **假设**构建安装包（mac/win），**当**electron-builder 打包完成，**则**产物 `resources/app-update.yml` 必须存在（afterPack 写入 `updaterCacheDirName`）——electron-updater 下载前会读取该文件（`configOnDisk`），缺失时下载阶段抛 ENOENT 并降级为下载页提示（修复：构建未声明 publish 配置时 electron-builder 不生成该文件）。
10. **假设**用户在 S2 重启确认框选「立即重启」或点击「重启」按钮后再确认，**当** webview 下发 `desktopUpdateRestart` 命令，**则**宿主必须立即复位更新状态并推送（按钮消失，S3）后调用 quitAndInstall 退出并安装新版本（Windows 静默安装 + `--force-run` 装完自动重启，不再弹二次确认对话框）。重启安装前应用即将退出，无需任何 toast/加载态反馈——按钮消失即反馈（toast 加载链路已随 2026-09-03 裁决删除）。
11. **假设**应用已登录企业版且持续运行（不退出、不重启），**当**运行期跨过固定的检查间隔（首版 1 小时），**则**宿主必须再次自动触发更新检查（与启动自动检查同一路径：按当前 updateChannel 查对应 feed，见场景 1；未登录按场景 2 不执行检查，静默）；该轮询只负责「查」，命中后仍自动开始后台下载（场景 3，下载中卡片无按钮），**不得自动安装/自动重启**——重启仍由用户在确认框里点（S1–S3）；轮询检查失败按场景 5 静默处理（等同启动自动检查），不影响后续轮询；应用退出（dispose）后必须停止轮询，不得留下悬挂定时器。轮询是启动自动检查的重复，两者行为一致（无任何用户反馈），提示只出现在场景 6 的开关重查上。
12. **假设**应用是 macOS Intel x64 构建（手动旁路构建，见「跨平台分发」场景 3），**当**触发任何更新检查（启动自动检查 / 运行期轮询 / 「接收 Beta 版更新」开关重查），**则**必须直接返回「无更新」且**不得**向 feed 发起任何请求（不调 `setFeedURL`、不调 electron-updater 的 `checkForUpdates`）——feed 里的 mac 更新包只有 arm64 一份，electron-updater 不区分架构，拉下来替换后 Intel 机器上的应用会直接起不来。判定只落在宿主（`updateAutoUpdater.ts`），webview 与账户卡片状态机不受影响（永远收不到就绪推送），x64 用户升级只能重新拿一份 x64 包。

---

### 用户故事：接收 Beta 版更新（设置项）（优先级：P1）

作为已登录企业版的桌面端用户，我希望在设置页「全局设置」的「桌面端设置」区块（2026-09-08 拍板：与「主题」一道从「基础设置」拆出独立成区）中开启「接收 Beta 版更新」，以便提前试用通过 codechat 下载管理测试通道分发的版本。

**为什么是这个优先级**：版本模型 S1（每构建 Z+1、三端同号，beta/正式仅靠分发通道区分）下，桌面 beta 与正式同源——codechat 下载管理加 channel（vusion/codechat #33），客户端差异仅为 feed 目录（`desktop-beta/` vs `desktop/`）。开关是桌面端接触测试版本的唯一入口，默认关闭（stable），正式用户不受影响；未登录用户无 serverUrl、本就无 codechat feed，开关置灰与 beta 无交集。

**独立测试**：登录后开启「接收 Beta 版更新」→ 命中 `desktop-beta` feed 的更高版本并进入账户卡片 S0–S3 全流程；关闭 → 切回 stable feed，正式未追平已装测试版号时提示等待、不降级；未登录时开关置灰不可切换、不触发任何更新检查。

**验收场景**：

1. **假设**桌面端用户打开设置页「全局设置」，**当**查看其下「桌面端设置」区块，**则**必须显示「接收 Beta 版更新」开关（默认关闭 = updateChannel=stable）；VSCE/JetBrains 设置页不得显示该区块与该行（仅桌面端渲染）。
2. **假设**用户未登录企业版（无 serverUrl），**当**查看「接收 Beta 版更新」开关，**则**开关必须置灰不可切换并说明原因（如「登录后可接收测试版更新」）；更新检查按「桌面端自动更新」场景 2 不触发（未登录不查更新），与 beta feed 无交集。
3. **假设**已登录且开关关闭（updateChannel=stable），**当**用户开启「接收 Beta 版更新」，**则**宿主必须把 updateChannel 置为 beta 并持久化（重启后保持），并立即按 `serverUrl/api/downloads/desktop-beta/{mac|win}/` 重查一次——发现更高版本则进入账户卡片更新按钮状态机 S0–S3（见 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机 S0–S3」，命中即在后台静默下载），无更高版本则保持现状（账户卡片不出现「更新」按钮）**并给一条蓝色信息提示「当前已是最新版本」**——这条结果提示必须声明 **info 语义**（顶部全局 toast 走 `type: "info"`：蓝色 soft 底 + ⓘ 图标，浅色 `#eff6ff` / `#2563eb`、深色 `#1b2939` / `#8bbcf0`），不得再用缺省中性面（设计师 2026-11-10 预览评论：「已是最新版本那个提示用蓝色的信息提示」）。同一开关触发的另两条结果提示同样按语义声明，不留中性面：「正式版发布后将自动更新」（场景 5）为 **info**、「检查更新失败，请稍后重试」（场景 4）为 **error**（`type: "error"`：红色 soft 底 + × 图标，浅色 `#fef2f2` / `#dc2626`、深色 `#332021` / `#fc4e52`），设计师同日追加「可以一起改」。
4. **假设**已登录且开关开启（updateChannel=beta），**当**应用触发更新检查（启动自动 / 运行期轮询 / 开关重查），**则**一律查询 beta feed 而非 stable feed；**当**beta feed 不可达或元数据解析失败，**则**按自动更新故事场景 5 错误处理（自动检查静默、开关重查提示「检查更新失败，请稍后重试」），不得静默回退 stable feed、不得崩溃。
5. **假设**已登录且开关开启（updateChannel=beta），**当**用户关闭开关（切回 stable）触发即时重查且已装版本高于 stable feed 最新版本（曾接收测试版、正式尚未追平），**则**不得降级、不得改查 beta feed，必须提示「正式版发布后将自动更新」而非「当前已是最新版本」；**当** stable feed 最新版本高于已装版本，**则**按自动更新故事场景 1-6 正常进入 S0–S3 升级（命中即在后台静默下载，重启仍由用户点）；启动自动检查与轮询在无更新时保持静默。

---

### 用户故事：更新内容（Release Notes）（优先级：P2）

作为桌面端用户，我希望在「重启以完成更新」这一步看到本次更新包含哪些改动，以便在重启打断当前工作之前知道这一版值不值得现在升级。

**为什么是这个优先级**：展示时机对齐 Electron 官方的 auto-updater 最佳实践——`autoUpdater.on('update-downloaded', (event, releaseNotes, releaseName) => dialog.showMessageBox({ message: releaseNotes, detail: '重启以完成更新…' }))`，即**下载完成、重启之前**是用户唯一愿意读一屏文字的时机（原生 `update-available` 事件无任何参数，检查阶段拿不到记录）。更新链路本身已由 P1 故事闭环，记录属于「知情权」增强，故排 P2。

**三个必须写死的约束**（它们决定了本故事的实现边界）：

1. **Electron 只负责「传」，不负责「生成」**：原生 Squirrel.Mac 从更新服务端的 JSON feed 取，electron-updater 从 `latest*.yml` 的 `releaseNotes` 取——Electron 永远不会从 git 里变出 changelog。我们用的是 electron-updater + codechat 生成的 feed，所以记录必须由**发版链路**产出、由**服务端**承载。
2. **客户端无法解析 git commit**：安装包里既没有 `.git` 也没有版本历史，「把 commit 解析成变更记录」只能发生在**发版时**（CI/脚本），客户端只接收成品数组。
3. **「上一版是谁」不能由发版动作判断**：我们的版本模型是「每构建 Z+1、三端同号，beta 与正式只靠分发通道区分」（见下文「接收 Beta 版更新」），因此**大量版本只进 beta、永不进 stable**。若按通道取「该通道上一次发布」生成**累积**文本，则同一版本的两个通道是两份不同文本（1.6.1 的 beta 记录 = `1.6.0→1.6.1`，stable 记录 = `1.5.5→1.6.1`），而 ops 上传是 `--channels stable,beta` **一次**提交两条通道，等于要求同一次上传为两个通道传两份内容；且跨度更长的用户（1.4.x 直跳 1.6.1）仍会漏掉窗口之前的改动。⇒ 每个版本**只记自己的增量**（与通道无关，一次生成、任何通道复用同一份），feed 下**最近若干版本组成的数组**，由**客户端**按「已装版本」过滤合并。这条是 electron-updater 的官方形态：`UpdateInfo.releaseNotes` 本就是 `string | Array<{ version, note }>`，generic provider 把 `latest*.yml` 里的同名字段**原样透传**，数组不需要任何私有约定。

**独立测试**：在仓库里跑 `node packages/desktop/scripts/release-notes.mjs --since wave-desktop@<prev> --to wave-desktop@<cur>`，验证输出为平铺 markdown 列表、`chore/docs/style/test` 与 bump 提交被丢弃、前缀与 PR 号被去掉；给 fake feed 塞**数组**形态的 `releaseNotes` 跑宿主 + webview，验证宿主按已装版本过滤、S2 重启确认框按版本分段渲染；同一份内容改成**字符串**形态，验证宿主包成单元素数组后行为一致；把该字段从 feed 移除，验证 S2 确认框与现状逐字一致、更新全流程不受影响；私有化侧用假 bundle（多个 `release-notes/<版本>.md`）+ 假发布接口跑一遍交付脚本，验证「一次批量提交全部版本」「接口 404 时只告警、退出码仍为 0」「本版记录仍随 init 提交」。

**验收场景**：

1. **假设**桌面端发版（`wave-desktop@<version>` tag 已打），**当** CI 构建桌面安装包，**则**必须用 `packages/desktop/scripts/release-notes.mjs` 生成该版本的变更记录：取**上一个 `wave-desktop@*` tag 到当前 tag** 之间的提交（即该版本的增量，**与分发通道无关**——同一次发布同时进 stable 与 beta 时两通道共用这一份文本），**丢弃** `chore` / `docs` / `style` / `test` / `ci` / `build` 类型提交与版本号 bump 提交（`chore: bump …`），其余提交**去掉 `type(scope):` 前缀与尾部 PR 号**后**平铺**为 markdown 列表（不分组、不排序、不加图标、不加作者与链接）；没有任何条目时不产出记录（不得产出一个空文件冒充「有记录」）。脚本必须有单测（提交标题 → 期望输出）。
2. **假设**同一份生成产物，**当** CI 创建 GitHub Release，**则**必须以它为 Release body（`body_path`），并**停用** `generate_release_notes`——「GitHub Release 正文」与「客户端看到的记录」必须**同源同一份文本**，不得一处手写一处生成。
3. **假设**安装包上传 codechat，**当** ops 上传三件套，**则**必须把变更记录一并提交给发布接口，由服务端以**版本维度**落发布台账——**不得按平台行（mac-dmg / mac-zip / win-exe）分存**（feed 只取 mac-zip 与 win-exe 两行，按行存会让另一平台读不到），也**不得按通道分存**（版本维度天然共享，同一次 `--channels stable,beta` 上传只提交**一份**记录文本）。
4. **假设**服务端把记录写进 feed，**当**生成 `latest*.yml`，**则** `releaseNotes` 必须是**数组**（`[{ version, note }, …]`，与 `version`/`files`/`path`/`sha512`/`releaseDate` 同级），由服务端按版本维度**倒序**取**最近 200 个版本**、总长不超过 **128KB**（超出只保留最近若干，静默截断；上限按「私有化客户直跳几十版」留足余量——全量历史实测 60 版约 79KB）——不得下发单字符串，也不得只下发目标版本一项；某项本身没有记录（该版本脚本未产出文件）时跳过该项，不得留空串项。
5. **假设**客户端执行更新检查，**当**收到 electron-updater 的 `update-available` / `update-downloaded`，**则**宿主必须把 `UpdateInfo.releaseNotes` **归一化并按已装版本过滤**后作为 `update.releaseNotes` 随 `desktopAccountInfo` 推送（契约见 [desktop-account.md](./desktop-account.md)「数据契约与命令」）：provider 返回**数组**时逐项保留 `compareVersions(parseVersion(item.version), parseVersion(app.getVersion())) > 0` 的项（复用 `packages/desktop/src/main/version.ts`）、版本号不可解析的项丢弃、按版本倒序排列；provider 返回**字符串**时包装成单元素数组 `[{ version: info.version, note }]`；过滤后为空、或该字段缺失/空串/仅空白时**不下发**。webview 在重启确认框里渲染（见 [desktop-account.md](./desktop-account.md)「账户卡片 · 更新按钮状态机 S0–S3」场景 3）——**过滤只发生在宿主，webview 不认识版本比较，只渲染收到的数组**。更新链路（检查 → 自动下载 → 就绪确认框 → 重启）在任何形态下都一字不变，**不得**因记录缺失或格式不认识而报错、阻塞下载或误判「无更新」。
6. **假设**用户从某个版本升级，**当** S2 重启确认框渲染记录，**则**只能看到**比自己已装版本新**的条目，且**中间只进 beta、没进 stable 的版本一并包含**：beta 逐版用户（1.6.0 → 1.6.1）只看到 1.6.1 一条；stable 跳版用户（1.5.5 → 1.6.1，中间 1.5.6 / 1.6.0 只进 beta）看到 1.6.1、1.6.0、1.5.6 三段、**不含** 1.5.5；跨通道用户（先 beta 装 1.6.0、再切回 stable 升 1.6.1）只看到 1.6.1。**不论用户路径如何，「已装版本及更旧」的条目一律不出现，也不出现重复条目。**
7. **假设**服务端把记录写进 feed，**当**生成 `latest*.yml`，**则**必须经 YAML 序列化写成块标量（记录里的 `:`、`#`、`-`、缩进不得破坏语法）——feed 语法错误会让**所有**客户端的更新检查失败（`ERR_UPDATER_INVALID_UPDATE_INFO`），比没有记录严重得多；服务端已支持该字段（vusion/codechat #50，v1.6.6 起，线上 feed 实测带 `releaseNotes` 数组），feed 冒烟作为服务端每次改动该字段时的验收项（拉取 yml 能被 yaml 解析、`releaseNotes` 是非空数组且每项 `version`/`note` 均为字符串），本仓侧也要有一条「缺字段/坏形态（字符串、坏数组、空值）不影响更新」的测试。
8. **假设**记录由 commit 解析而来，**当**同一功能在发布窗口内被多个 PR 迭代（新增后又调整位置、去掉其中一部分），**则**允许这几条同时出现——记录是**提交摘要**而非成品文案；本故事**不**引入人工覆盖入口（不做 `release-notes/<version>.md` 之类的手写覆盖），需要人工润色的文案另立故事。
9. **假设**客户端已连接企业服务，**当**展示变更记录，**则**不得为此发起任何额外网络请求（不查 GitHub Releases、不查文档站、不为中间版本按需拉取）——记录随 feed 一次下发，与自动更新故事场景 1「不得再查询 GitHub Releases」一致；未登录（无 serverUrl）用户不检查更新，自然也看不到记录。
10. **假设**私有化部署的桌面端物料由离线镜像一次性上传（一次交付只有**一个新版本**的安装包），**当**在客户实例上执行这次交付，**则**必须把包内**每个版本**的记录一次批量提交给发布接口（`POST /api/publish/desktop/release-notes`，`{"notes":[{version,note},…]}`，服务端按**版本**维度覆盖写 ⇒ 重复交付幂等），**不得**只提交本次交付那一版，也**不得**为补历史记录重传那些版本的安装包（350MB × N）；本版那一份**仍需**随 desktop `init` 提交，兜住「客户实例的服务端还没有批量接口」。
11. **假设**客户实例的服务端不支持批量补录接口（该实例 codechat 版本过低，404），**当**交付脚本补录历史记录，**则**必须降级为**告警**并把原因打进日志、**不得**因此让整次交付失败；本版记录仍随 `init` 提交，客户端更新链路与「本次更新内容」展示逐字不变（只是历史版本段补不上）。

## 边界情况

- **内置 CLI 缺失或损坏**：本地会话的内置 CLI 文件随安装包发布，若缺失或不可执行（安装损坏），应用必须显示重新安装应用的引导信息，不得尝试从网络安装。

- **内置 CLI 复制到用户目录**：安装目录只读，内置 CLI 在首次启动或内置与运行时副本的 `dist/bundle/wave.mjs` 字节（sha256）不一致时复制到 `~/.wave/cli/<end>/`（入口 `bin/wave-code.js`）；复制只替换 CLI 文件（`dist/`、入口、`package.json`），保留 `node_modules/`（运行时依赖缓存，rg 与 sharp）。

- **运行时依赖自装与缓存**（rg 与 sharp 同一套机制）：宿主自带的那份 CLI 不带 `node_modules`，依赖由 **CLI 在启动期**按「运行时依赖表」自装到共享 `~/.wave/cli/node_modules/`（rg 在 `@vscode/` 下），落点与旧实现相同 ⇒ 已有缓存直接命中、不重复下载；npm 安装的 `wave-code` 自带这些依赖、第一步即短路。就绪判定**先看文件系统存在性、再看加载**（不得 `require` 一个尚不存在的包——那次失败会把「不存在」按路径缓存进进程，同进程内包随后落盘也解析不到）。版本选择、sha512 校验、原子落地、保留可执行位等细节见 [stdio-transport.md](../ui/stdio-transport.md)「边界情况 · 运行时依赖自装与缓存」。

- **运行时依赖下载失败只降级、不阻断启动**：CLI 在启动期等依赖就位（避免「刚启动就贴图/搜索」撞上还没装好），但安装失败不抛错、不弹 toast——记一行警告后照常提供会话服务（Grep 报"ripgrep is not available"、超限图片按降级路径处理）；同一进程内不重试，下次启动再试。应用不再在启动 CLI 前代装或拦截（旧行为：rg 下载失败即 toast 提示初始化失败）。

- **本地与远程均不依赖系统 Node.js**：本地会话由 Electron 内置 Node 运行内置 CLI；SSH 远程主机**一律**由桌面端推送托管运行时到 `~/.wave/runtime/node/` 并用它启动 daemon（见「远端主机无需预装 Node」），**不看远端系统 Node**——不跑 `node -v`、不读登录 shell 的 PATH、不做版本管理器路径推断。因此远端未安装 Node.js/npm、版本低于 22、由 nvm 管理、或装了却不可执行，均不影响任何会话。本机 WSL 发行版属同一条口径（运行时同样由 Windows 侧推入 `<发行版 HOME>/.wave/runtime/node/`，登录 shell 只用来取 `$PATH`，见 [desktop-wsl.md](./desktop-wsl.md) 场景 5/20/21）。

- **运行时永不由远端下载**：无论远端能否出网，运行时的获取都发生在**桌面端**——隔离网段（无外网出口但开放 ssh）是这批客户的典型环境，让远端下载等于把方案建在不成立的前提上。桌面端取不到目标平台运行时即报错停在明确失败态，**不退回远端已有的系统 Node**：那会把「我们验证过的一份运行时」换成「版本未知、能否执行未知」的一份，也正是本故事要消灭的状态。

- **运行时的出网侧与 rg 不同（刻意的边界）**：Node 运行时由桌面端取样、随 ssh 推送，远端全程不出网即可拿到 CLI + 运行时并开工；而 rg/sharp 仍由**远端 CLI 自己**从 npmmirror 取（既有机制，见下「远端运行时依赖由远端 CLI 自取」）。因此在完全隔离的远端上：会话可用，但 Grep 报「ripgrep is not available」、超限图片走降级路径——这与本次改造前一致、不是回归（改造前连 CLI 都跑不起来）。把 rg/sharp 也改成桌面端代推需要改 `runtimeDeps` 的分发路径，不在本次范围。

- **远端目录布局**：远端 CLI 固定位于 `~/.wave/cli/desktop/`（`bin/wave-code.js` + `dist/bundle/wave.mjs` + `package.json`），与本地 per-end 目录同名；CLI 的托管 Node 运行时位于 `~/.wave/runtime/node/`（与 JetBrains 插件共用同一位置与同一份缓存，按「固定版本 + 平台」的 marker 判定是否可用）；远端运行时依赖（rg/sharp）位于共享 `~/.wave/cli/node_modules/`（替换 `desktop/` 或运行时目录时保留，不重复下载）。

- **远端同步判据取内置 CLI 内容而非版本号**：GUI 与内置 CLI 版本相互独立（publish.yml 明示 GUI 可单独发版不发布 CLI npm 包），同步判据是内置 `resources/wave-cli/dist/bundle/wave.mjs` 与远端副本的字节（sha256）比较，绝不是 `app.getVersion()`，也不以 `package.json` 的 wave-code 版本号为准（版本号未 bump 但字节已变也必须同步）——旧机制曾对 npm 上不存在的 GUI 版本号发起安装而 404。

- **远端运行时依赖由远端 CLI 自取**：远端 CLI 不带 `node_modules`，rg/sharp 由远端 CLI 在启动期自己从 npmmirror 下载到共享 `~/.wave/cli/node_modules/`——只需远端出网（运行时由桌面端推送，与远端系统 Node 无关），**不再要求远端安装 npm**（旧机制在远端执行 `npm install --prefix ~/.wave/cli`）；server 无出网时 CLI 推送不受影响（走 ssh），daemon 照常启动、仅 grep 与超限图片降级，恢复网络后下次启动自动补齐。**远端 daemon 是长驻进程**（桌面端复用存活的 daemon，仅在内置 CLI 字节变化时重启），因此一次误判会粘住整个 daemon 生命周期：就绪判定必须诚实——判定为「已安装但无法加载」时，包要么真的不在磁盘上，要么真的加载不起来。

- **desktop-beta feed 依赖 codechat 通道**：beta feed（`/api/downloads/desktop-beta/{mac|win}/`）由 vusion/codechat #33 提供，自 codechat v1.2.0 起已上线（线上 `desktop-beta/{win|mac}/latest.yml` 实测 200，且与 stable feed 通道隔离）；通道不可用时（私有化实例未跟版、或企业未开通下载管理），开启「接收 Beta 版更新」后的检查仍按自动更新故事场景 5 错误处理（启动静默、手动提示检查失败），不得静默回退 stable feed 或崩溃。

- **updateChannel 不进共享配置**：「接收 Beta 版更新」开关持久化于桌面 configStore 顶层（userData/wave-desktop.json，theme 先例），不写入 settings.json、不同步到远程 CLI 或账号级配置；默认 stable。

- **变更记录是提交摘要，不是成品 changelog**：由 squash 后的 commit 标题生成（去前缀、丢 chore/docs/style/test/ci 与 bump），因此同一功能的多次迭代可能同时出现，某条描述的也可能是该版本终态之前的中间行为。它只在 S2 确认框承担「这一版大概改了什么」，不承诺完整性——feed 的数组上限是最近 200 个版本 / 128KB，跨度更长时旧版本的条目被静默截掉；也不替代 GitHub Release 上的 compare 链接。

- **数组里某项没有记录不算异常**：某版本脚本未产出文件（该版本全是 chore 类改动）时只是缺这一项，服务端直接跳过该项；客户端按「已装版本」过滤后可能只剩一两段甚至为空，为空时 S2 确认框不渲染记录块。

- **记录缺失不阻塞任何东西**：feed 里没有 `releaseNotes` 时（老版本 codechat、私有化实例未跟版到 v1.6.6、或该版本本来没产出记录），客户端按「更新内容」场景 3 降级——确认框与加记录块之前逐字一致，发版、上传、检查、下载、重启全流程不受影响。反方向（feed 里写了语法错误的 YAML）才是真故障，由服务端改动该字段时的 feed 冒烟拦住。

- **Intel x64 不参与自动更新**：x64 是手动旁路构建（见「跨平台分发」场景 3），feed 中 mac 只有 arm64 包且 electron-updater 不区分架构，因此宿主在 `darwin + x64` 上直接短路更新检查（不请求 feed，见「桌面端自动更新」场景 12）。代价是 x64 用户看不到任何「更新」入口——有意为之：宁可让用户手动重拿包，也不能让他们升级到一个无法启动的版本。

- **未登录不触发更新检查**：无 serverUrl 时，启动自动检查与运行期轮询均不得执行更新检查（不查 GitHub Releases、不启动 electron-updater），且应用里没有任何手动触发入口（状态对话框的「检查更新」按钮已不提供）；曾用于未登录回退的 checkForUpdate/updateChecker 链路已删除（2026-09-09 拍板）。

- **运行期轮询只查不安装**：轮询与启动自动检查同源（都由宿主自己发起、都不给用户反馈），发现新版本即自动后台下载（与启动那次同一条路径，`autoDownload` 保持默认开启），但**绝不自动安装/自动重启**——重启是用户唯一必须点的下一步；间隔为固定常量（首版 1 小时），与启动那次的「只跑一次」检查相互独立（轮询不得让它变成两次启动语义）；定时器生命周期随宿主 dispose 结束。

## 非目标（明确排除）

- **Linux 打包**：首版仅 macOS（arm64；Intel x64 仅手动旁路构建）与 Windows。

- **Intel x64 进发布链路**：x64 产物不进 GitHub Release、不进 codechat 发布台账与 feed、不参与自动更新（见「跨平台分发」场景 3 与「桌面端自动更新」场景 12）。

- **Windows 更新包签名校验**：Windows 安装包未签名，electron-updater 对未签名当前应用不校验更新签名（与现分发一致，SmartScreen 警告不在自动更新范围解决）。

- **Linux 自动更新**：首版仅 macOS（arm64）与 Windows。

- **CI 发布自动上传**：CI 保持 `--publish never` 零改动，安装包由 ops 手动上传 codechat file-center，与 vscode/jetbrains 分发方式一致。

- **更新安装的推迟调度**：重启安装立即执行（quitAndInstall），不做「推迟到下次退出应用」的调度。

- **应用内历史变更记录 / 安装后「新版本内容」弹窗**：只展示「即将安装的这一版」的记录，且只在 S2 确认框那一屏；不做历史版本列表页，也不做安装完成首次启动时的「新版本内容」弹窗（后者需要把记录打包进安装包，与 feed 口径是两条通道）。

- **手写覆盖变更记录**：不提供 `release-notes/<version>.md` 之类的人工覆盖入口，记录一律由提交解析生成（润色文案的需求另立故事）。
