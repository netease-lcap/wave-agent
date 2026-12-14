---
name: "Daemon 客户端命令"
description: "`wave daemon` 子命令组：按需拉起常驻 daemon，创建、查看、阻塞等待空闲、续聊、审批、中断、销毁后台会话，并优雅停止/重启 daemon（默认 socket 在 POSIX 是 unix socket、在 Windows 是命名管道）"
order: 95
---

# 功能规格说明：Daemon 客户端命令

**创建日期**：2026-08-12

## 概述

`wave --daemon <socket>` 在主机上启动一个 JSON-RPC over 本机 socket（POSIX：unix domain socket；Windows：命名管道）的 daemon，托管后台 agent 会话（桌面端经 SSH 隧道访问）。目前除了 `--daemon` 启动标志外，没有任何面向用户的 CLI 命令可以查看 daemon 里托管了哪些会话、会话进度如何、或向会话注入消息继续对话——这些能力只存在于 JSON-RPC 协议层，普通用户与脚本无法直接使用。本规格定义 `wave daemon` 子命令组，将已验证的协议流程（创建会话 → attach → 读消息 → 阻塞等待空闲 → 注入消息 → 审批挂起的权限请求 → 中断生成 → 销毁会话 → 优雅停止/重启 daemon 进程）封装为十一条命令（`create` / `list` / `status` / `wait` / `send` / `respond` / `abort` / `destroy` / `rename` / `stop` / `restart`），并让每条命令的会话参数同时接受完整 sessionId、唯一 id 前缀与会话名字（见「按名字寻址会话」故事），供用户在远端主机直接执行（或经 `ssh <host> wave daemon ...` 在远端主机上执行），也供桌面端 / IDE 插件随包分发的 CLI 执行（客户机不必全局安装 `wave`，见「桌面端 / IDE 插件里的会话也能跑 daemon 命令」故事）；运行位置不限远端——本机跑 daemon（内置 wave-daemon 技能把长任务委派给后台会话）与远端主机是同一套命令，平台差异只体现在默认 socket 的形态上（见「平台适配：默认 socket 的形态」故事）。daemon 一经拉起即常驻（空闲不退出，仅在被 stop/restart 优雅关闭、kill / 升级重启 / 机器重启后消失）——除 `stop` 外，任一子命令连接 socket 失败（daemon 未运行）时自动以 nohup 方式拉起 daemon（`wave --daemon ~/.wave/daemon.sock`）并重试连接，按需即用；`stop` 永不自动拉起，daemon 未运行时幂等成功（restart 未运行时等价于直接拉起）。

## 用户场景与测试 _（必填）_

### 用户故事：Daemon 命令组与默认 socket（优先级：P0）

作为在远端主机上使用 daemon 的用户，我希望通过 `wave daemon` 子命令组（`create` / `list` / `status` / `wait` / `send` / `respond` / `abort` / `destroy` / `stop` / `restart`）访问 daemon，固定连接默认 socket，以便无需了解 JSON-RPC 协议即可创建、查看、阻塞等待空闲、续聊、审批、中断、销毁与优雅停止/重启后台会话。

**为什么是这个优先级**：这是整个命令组的地基——没有统一的命令入口与 socket 寻址规则，create/list/status/wait/send/respond/abort/destroy/rename/stop/restart 无从谈起；daemon 只监听本机 socket、不暴露网络端口，因此客户端命令一律连接默认 socket（POSIX `~/.wave/daemon.sock`；Windows 是同一默认值的管道形态，见「平台适配：默认 socket 的形态」故事），不提供 `--socket` 覆盖参数，避免支持本地转发 socket 等非目标用法。daemon 一经拉起即常驻运行（空闲不退出）：除 `stop` 外任一子命令连接失败时自动以 nohup 方式拉起 daemon（`wave --daemon ~/.wave/daemon.sock`，nohup+重定向使启动器立即返回）并重试连接，按需即用——`stop` 不会拉起 daemon（未运行时幂等成功），`restart` 未运行时等价于直接拉起。

**独立测试**：在远端启动 daemon 后运行 `wave daemon list` 能列出会话；daemon 未运行时运行任一子命令会自动拉起 daemon 并重试连接（成功则命令照常执行，失败则给出明确错误提示）。

**验收场景**：

1. **假设** 远端 daemon 正在运行，**当** 用户运行 `wave daemon list` 时，**则** 命令连接默认 socket（`~/.wave/daemon.sock`）并列出该 daemon 当前托管的全部会话（进程内存中 live 的会话）。
2. **假设** daemon 未运行或 socket 文件不存在（含 daemon 被 stop / kill / 升级重启 / 机器重启后），**当** 用户运行任一除 `stop` 外的 `wave daemon` 子命令时，**则** 命令自动以 nohup 方式拉起 daemon（`wave --daemon ~/.wave/daemon.sock`，nohup+重定向使启动器立即返回）并重试连接——daemon 一经拉起即常驻（空闲不退出）、按需即用；仅当拉起的 daemon 在启动超时内仍未就绪时，命令才以非零退出码退出并给出明确错误，不进入 TUI、不挂起。`stop` 在 daemon 未运行时是幂等成功（不拉起 daemon），`restart` 未运行时等价于直接拉起（见「停止与重启 daemon」故事）。
3. **假设** 用户运行 `wave daemon list` 时，**当** 命令执行期间没有需要交互的输入，**则** 命令运行完即退出（非交互式），stdout 输出结果、stderr 输出诊断，便于脚本与管道消费。
4. **假设** 用户误以为 `wave daemon` 与 `wave --daemon <socket>` 相同，**当** 对比两者行为时，**则** `wave --daemon` 启动 daemon（服务端），`wave daemon <子命令>` 访问 daemon（客户端），两者语义不同、互不干扰，帮助文本中明确区分。
5. **假设** daemon 已拉起、托管的所有会话均已停止且无任何客户端连接（空闲状态持续远超原 60 秒宽限期），**当** 用户查看该 daemon，**则** daemon 必须保持运行不自动退出——进程内存中的会话注册表与挂起状态持续保留；daemon 只在被 kill / 升级重启 / 机器重启后消失，届时下一次子命令连接失败会再次自动拉起（场景 2）。

---

### 用户故事：平台适配——默认 socket 的形态（优先级：P1）

作为在 Windows 本机使用 daemon 的用户（含内置 wave-daemon 技能把长任务委派给后台会话），我希望 daemon 在 Windows 上同样能被按需拉起并常驻，客户端的寻址规则与 POSIX 完全一致（固定默认 socket、无 `--socket` 覆盖、失败即报错），以便同一套命令与技能在两个平台上行为一致、不必为平台准备两套用法。

**为什么是这个优先级**：Windows 上 libuv 只接受 `\\.\pipe\` 形态的监听名——给一个文件系统路径（`C:\Users\<user>\.wave\daemon.sock`）去 `listen` 会直接 `EACCES`，那个 `.sock` 文件根本建不出来。所以现状不是「Windows 上 daemon 慢一点/不稳」，而是「Windows 上 daemon 100% 起不来」：任一子命令自动拉起 → 子进程秒退 → 客户端白等启动超时 → 报一句与真实原因无关的 `(ENOENT)`。而 daemon 已经是「后台任务委派」这条主流程的入口（内置 wave-daemon 技能在 Windows 上同样被挂出来给模型用），Windows 用户是一等公民，这条链必须能跑。**跨仓**：只改本仓（CLI 的 socket 寻址与 daemon 启动），协议与桌面端不变；桌面端连 POSIX 远端主机在 Windows 客户端上本来就能用（本地转发端已改用 127.0.0.1 TCP 端口，见 desktop-remote.md）。

**独立测试**：Windows 上删掉已有 daemon 后运行 `wave daemon list`，验证它自动拉起 daemon 并输出会话列表（不白等超时、不报 `EACCES`）；`wave daemon create` → `status` → `send` → `wait` → `destroy` → `stop` 全链路在 Windows 上跑通，`stop` 后再次 `list` 能重新拉起；在 Windows 上并发起两个 daemon（手工 `wave --daemon <同一管道名>` 两次），验证第二个明确报「已在监听」而不是抛 `EADDRINUSE`；POSIX 上现有 daemon 测试全绿、`~/.wave/daemon.sock` 的文件形态与 stale socket 清理行为逐字不变。

**验收场景**：

1. **假设** 在 POSIX（Linux / macOS）上，**当** daemon 按需拉起或手工 `wave --daemon <path>` 启动时，**则** 默认 socket 仍是文件形态的 `~/.wave/daemon.sock`，行为与今天完全一致：stale socket 探活-清理（`ECONNREFUSED` 即视为无监听者、删除后重新监听）、非 socket 的普通文件直接 unlink、shutdown 时删除 socket 文件——这些一律不因适配 Windows 而改变。
2. **假设** 在 Windows 上，**当** daemon 启动或任一子命令连接时，**则** 默认 socket 是命名管道 `\\.\pipe\wave-daemon-<摘要>`，其中摘要由默认 socket 路径（家目录派生）稳定派生：同一用户恒定、不同用户/不同家目录不同（管道名是**机器全局命名空间**，本机所有 OS 用户共享 `\\.\pipe\`，因此必须带用户唯一成分；且不能直接拼家目录路径——路径里的 `\` 与 `:` 在管道名中非法）。服务端与客户端经**同一个映射函数**得到同一个名字，不得各写一份常量。
3. **假设** 在 Windows 上手工 `wave --daemon <path>` 启动，**当** 调用方给出的不是默认值时，**则** 该路径按原样使用（调用方自己给的管道名照用；给出其他文件路径也照用，因此会以真实的 `EACCES` 明确失败而不是被悄悄改名）——映射只作用于「默认 socket 路径」这一处，且服务端与客户端都做同一次映射：调用方把默认路径显式写出来（`wave --daemon ~/.wave/daemon.sock`）时，服务端监听的仍是客户端会去连的那根管道，不会因为「显式传了路径」就落到 `EACCES` 上。
4. **假设** Windows 上没有 daemon 在跑，**当** 任一子命令首次连接时，**则** 首个连接的失败码与 POSIX 的「socket 文件不存在」同形（`ENOENT`），因此按需拉起与重试逻辑不需要分平台分支，错误文案与退出码也一致。
5. **假设** Windows 上 daemon 进程被 kill / 机器重启（管道随监听进程消失，不留 stale 文件），**当** daemon 下次启动或子命令连接失败时，**则** 都不需要清理 stale socket（管道无从「残留」）：启动路径跳过探活/unlink，shutdown 路径也不需要删文件；同一台机器上的不同 OS 用户各自派生不同管道名，A 用户的 daemon 不会占用/抢走 B 用户的默认 socket。
6. **假设** Windows 上已经有一个 daemon 在监听默认管道，**当** 又启动一个（手工 `wave --daemon <同名管道>`，或并发拉起时落后的那一个）时，**则** 启动必须被拒绝并以「另一个 wave daemon 已在监听 <名字>」的明确文案非零退出，不得把 `listen EADDRINUSE` 原样抛给用户（POSIX 侧那句同义文案的等价表达）。
7. **假设** 在 Windows 上运行 `wave daemon stop` / `restart`，**当** daemon 收到 shutdown 时，**则** 语义与退出码与 POSIX 一致：`shutdown` RPC → 托管会话逐个销毁（转录存盘）→ 监听关闭 → 进程退出；客户端以「连接不再被接受」作为停止完成的判据（不依赖 RPC 响应、不检查文件是否消失），`stop` 在没有 daemon 时仍是幂等 no-op。
8. **假设** 在 Windows 上，**当** 会话在 daemon 里创建与运行（含 `create --worktree`、`status`、`wait`、`send`、`respond`、`abort`、`destroy`、退出码契约 0/1/3），**则** 行为与 POSIX 逐条一致——协议层本就与平台无关，本次只改传输层的寻址，不得为平台引入行为分叉。
9. **假设** 用户或模型（wave-daemon 技能）在 Windows 上按技能里的命令行事，**当** 技能文案提到默认 socket 时，**则** 文案必须说明「本机 daemon 的默认 socket 是平台相关的（POSIX `~/.wave/daemon.sock`、Windows 命名管道），但都由命令自己解析、不需要使用者手工填」，不得把 Windows 用户引到一条必然失败的路径上。

---

### 用户故事：按需拉起失败必须给出真实原因（优先级：P1）

作为遇到「daemon 起不来」的用户或 agent，我希望命令报的错里能看到 daemon 进程自己失败的原因（退出码 + stderr 最后一行），并在子进程秒退时立刻失败，以便当场判断是权限、路径、平台还是端口/管道占用，而不是先等满 10 秒、再看到一句与真实原因无关的 `(ENOENT)`。

**为什么是这个优先级**：自动拉起的子进程今天是 `stdio: "ignore"`——真实原因（如 `listen EACCES: permission denied <path>` 的整段堆栈）只存在于一个已经死掉、且没人收 stderr 的进程里；客户端手里只有首连的错误码，于是错误文案变成「started a daemon but it did not come up (ENOENT)」，而 `ENOENT` 其实是「socket 还不存在」这个**已经知道**的事实。再加上「子进程早就退出了」这个信号也没被用上，用户被迫等满启动超时。这条与平台无关（POSIX 上的依赖安装失败、权限、socket 路径不可写同样会被吞掉），Windows 只是最容易撞上的场景；诊断性是可观测性底线，没有它，任何后续的 daemon 故障排查都只能靠猜。

**独立测试**：人为制造 daemon 启动失败（把默认 socket 指向不可写位置 / 让 daemon 启动即抛错 / 在 Windows 上用一个非法监听名），验证子命令的 stderr 错误文案含 daemon 的退出码与 stderr 尾部一行、且在 1-2 秒内失败而非等满启动超时；并发拉起（两个客户端同时失败、各拉一个 daemon）时验证落后那一方不假报失败；日志文件存在且是追加写入、拉起前超阈值会轮换；daemon 正常启动时验证命令输出与退出码与今天一致（不泄漏日志路径到 stdout）。

**验收场景**：

1. **假设** 按需拉起的子进程在启动窗口内非零退出（启动即失败），**当** 客户端发现该退出时，**则** 它必须再给一个短暂撮合窗口（1-2 秒）继续尝试连接——覆盖「两个客户端并发拉起，自己这一个是落后者、而胜者尚未就绪」的情况；窗口内连上即按成功继续，仍然连不上则**立刻**以非零退出码失败，不得等满启动超时（默认 10 秒）。
2. **假设** 按 1 判定为失败，**当** 命令打印错误时，**则** stderr 的错误文案必须包含：本次要连的 socket 名字、子进程退出码、daemon 自身 stderr 的最后一行（去 ANSI、压成单行）；不得只报首连错误码。
3. **假设** daemon 进程被按需拉起，**当** 它的 stderr 需要留存时，**则** 必须重定向到日志文件（`~/.wave/logs/daemon.log`，追加写入；拉起前若超过约 1 MB 则轮换为 `daemon.log.1`，只轮换一代），客户端读它的尾部来构造 2 的错误文案——**不得**用管道常连父子进程的 stderr：常驻 daemon 活得比客户端久，父进程退出后再写 stderr 会 EPIPE，可能把常驻进程写死。
4. **假设** 拉起成功（daemon 正常常驻），**当** 子命令继续执行时，**则** 输出与退出码与今天完全一致：stdout 只承载命令结果，日志路径不出现在任何输出里（仅在 2 的失败文案中出现）。
5. **假设** 子进程一直存活但到启动超时仍未就绪（如首次运行在装运行时依赖），**当** 命令超时时，**则** 保持既有的超时语义与文案（socket 名字 + 未就绪），并把日志尾部最后一行作为补充信息附在后面；不得因为拿不到「已退出」信号而假报成功。
6. **假设** 日志目录不可写或无法创建（只读家目录、权限不足），**当** 拉起 daemon 时，**则** 不得因此失败：退化为首连错误码的既有文案（诊断信息变少，但命令与 daemon 都照常工作），日志失败只作为可选诊断能力降级。

---

### 用户故事：创建新会话（优先级：P0）

作为在远端主机启动后台任务的用户，我希望 `wave daemon create` 在 daemon 中创建一个新会话（可指定 `--worktree` 把会话建在新的 git worktree 里、可用 `--name` 给它起一个人能念的名字）并输出 sessionId 与名字，以便将后续的 send/abort/destroy 等操作指向该会话。

**为什么是这个优先级**：在原有命令之外补全会话生命周期——此前会话只能由桌面端/IDE 经 `initialize` 创建，纯 CLI 用户没有入口；协议层 `initialize` 不带 `restoreSessionId` 即无条件新建会话（无 attach 分支，无需存在性检查），命令是参数转发 + 输出 sessionId 的薄封装。默认 `workdir=当前目录`、`permissionMode=bypassPermissions` 对齐 daemon 后台任务用例（与 `wave -p --dangerously-skip-permissions` 的批处理心智一致）。

**独立测试**：运行 `wave daemon create` 输出新 sessionId 与名字，随后 `wave daemon status <sessionId>` 与 `wave daemon status <名字>` 都能看到该会话；`--workdir` / `--permission-mode` / `--model` / `--name` 参数正确透传到新会话；`--worktree [name]` 会先经协议 `createWorktree` 创建 git worktree，再用 worktree 路径作为 workdir 创建会话，且默认取 worktree 名作会话名。

**验收场景**：

1. **假设** daemon 正在运行，**当** 用户运行 `wave daemon create` 时，**则** 命令经协议 `initialize`（不带 `restoreSessionId`，因此总是新建而非 attach）在 daemon 中创建一个新会话，stdout 第一行输出新会话的 sessionId、第二行输出 `Name: <名字>`（退出码 0），二者都可交给后续 `status` / `send` / `abort` / `destroy` / `rename` 使用。「创建即有名」是本命令的一部分：名字的取值规则、重复名字的处理见「按名字寻址会话」故事。
2. **假设** 用户未显式传参，**当** 运行 `wave daemon create` 时，**则** 新会话默认 `workdir` 为命令运行时的当前目录、默认 `permissionMode` 为 `bypassPermissions`（无需审批即可后台执行，对齐 `wave -p --dangerously-skip-permissions` 批处理心智）。
3. **假设** 用户传入 `--workdir <路径>` / `--permission-mode <模式>` / `--model <模型>`，**当** 运行 `wave daemon create` 时，**则** 新会话以对应值创建（`permissionMode` 支持 default/bypassPermissions/acceptEdits/plan/dontAsk，非法值报错并以非零退出码退出，校验先于连接、不会拉起 daemon）。
4. **假设** daemon 未运行，**当** 用户运行 `wave daemon create` 时，**则** 命令自动拉起 daemon 并重试连接（与其余子命令一致的按需启动语义）；仅当拉起的 daemon 在启动超时内未就绪时才以非零退出码退出。
5. **假设** 用户传入 `--worktree [name]`，**当** 运行 `wave daemon create --worktree` 时，**则** 命令先经协议 `createWorktree`（params: workdir + name，name 缺省时由服务端自动生成）在目标仓库创建新的 git worktree，再用返回的 worktree path 作为 workdir 调 `initialize` 创建会话；stdout 依次输出 sessionId（第一行，保持脚本兼容）、`Name: <worktree 名>`（第二行）与 `Worktree: <path> (branch: <branch>)`（第三行）。会话的 workdir 是 worktree 路径本身（`git rev-parse --show-toplevel` 从该目录的返回，即链接 worktree 的顶层），与 `--workdir` 不共存（同时给出时 `--worktree` 优先）。

---

### 用户故事：按名字寻址会话（优先级：P0）

作为在远端主机用 `wave daemon` 派活和盯进度的用户，我希望每条会话都有一个可以说出口的名字（`wave daemon create --name fix-1275`，或用 `wave daemon rename <会话> <新名字>` 事后命名），并且**每个子命令都能用这个名字代替 sessionId**（完整 sessionId 与唯一 id 前缀照旧可用），以便我能对着终端说「看一眼 fix-1275 的进度」，而不是念一串 36 位 UUID。

**为什么是这个优先级**：寻址是所有子命令的入口，而 sessionId 不可念、不可记、不可手打——「这个对话短 ID 特别不方便，我总不能把 ID 全部念出来」。做成产品能力而不是给每条会话再建一张名字表：**名字就是会话已有的标题**（转录里的 `custom-title` 条目，即 `customTitle`），因此桌面端侧边栏、IDE 插件、会话选择器看到的是同一个标签，改名不需要新文件、新协议方法或新存储，`renameSession` 协议方法本来就存在。三层解析必须**顺序固定且只在一处决策**：完整 id → 唯一 id 前缀 → 精确名字——**名字不能覆盖前缀的含义**（把会话命名为 `c530` 不得让 `c530` 从「某会话 id 的前缀」变成「那条会话」）；反过来，一个**猜出来的**会话比一条错误信息危险得多（`send` 会把活派错人、`destroy --remove-worktree` 会删错工作树），因此歧义与未命中都必须**报错并列出候选**，绝不挑选。

**独立测试**：`create --name fix-1275` 后 `send fix-1275` / `wait fix-1275` / `status fix-1275` / `destroy fix-1275` 全部指向同一会话；不传 `--name` 时 `create` 打印的默认名字可用于后续寻址；两条同名会话下 `send <该名字>` 以非零退出码失败、stderr 列出两条候选（含 sessionId），而两条的 sessionId 仍各自可用；`rename <旧名字> <新名字>` 后旧名字失配、新名字可用；`daemon restart` 后仍可用名字寻址（会话不在内存里，靠磁盘索引解析）；一个字母都不同名的历史会话（无标题）仍可只用完整 sessionId 寻址。

**验收场景**：

1. **假设** 用户运行 `wave daemon create --name fix-1275`，**当** 命令成功时，**则** 新会话的标题（`customTitle`）被设为 `fix-1275`，且命令的输出在 sessionId 之后另起一行打印 `Name: fix-1275`（sessionId 仍是第一行，脚本兼容）；随后 `wave daemon list` 的 `Name` 列显示 `fix-1275`，并且 `status` / `wait` / `send` / `respond` / `abort` / `destroy` / `rename` 都可以用 `fix-1275` 代替 sessionId。
2. **假设** 用户运行 `wave daemon create` 而**不传** `--name`，**当** 会话创建成功时，**则** 名字按下述顺序取：① `--worktree <name>` 的 worktree 名（如 `--worktree mods-x` → 名字 `mods-x`）；② 否则为 `<会话工作目录的 basename>-<n>`（如 `wave-agent-3`），其中 `n` 从 1 起、**跳过已被占用的名字**，保证默认名字自己不会撞名——用户看不到默认名字被选中的过程，等他看到警告时已经晚了；默认名字同样受长度上限约束（超长截断）
3. **假设** 用户传入的名字为空 / 只有空白 / 含换行 / 超过 64 个字符，**当** 运行 `create --name` 或 `rename` 时，**则** 命令以非零退出码拒绝并给出具体原因（名字允许包含空格，引号是 shell 的事），且**校验先于连接**——名字非法时不会拉起 daemon、不会创建会话。
4. **假设** 机器上已有另一条同名会话（标题允许重复，桌面端本来就允许），**当** 用户 `create --name` 或 `rename` 到一个已存在的名字时，**则** 命令**照常执行**并在 stderr 警告「另一个会话已经叫这个名字，用该名字寻址会报歧义」，不把重复当失败——改名/命名的主目标是「可念」，不是唯一性约束。
5. **假设** 用户给某子命令的会话参数，**当** 该参数可被多种方式解释时，**则** 解析顺序固定为：① 完整 sessionId（精确匹配，**永不**再被当作名字）；② sessionId 的唯一前缀（十六进制、至少 4 个字符，多个匹配即歧义）；③ 名字的精确匹配（不做前缀、不做大小写折叠）。顺序不可颠倒：一条被命名为 `c530` 的会话不得抢走 `c530` 这个前缀的含义；反过来，形似 UUID 的**引用**（完整 id）不再被当作名字。
6. **假设** 引用的名字命中多条会话（或前缀命中多条），**当** 执行任一子命令时，**则** 命令**不得自行挑选**：以非零退出码失败，stderr 打印 `Ambiguous session reference "<引用>": matches N sessions by name|session-id prefix` 与一张候选表——每行含 sessionId、名字、状态（idle/generating，非本 daemon 托管的会话显示 not hosted）、工作目录、最后一条消息摘要（截断到一行，用来分辨两条同名会话）——并且**不执行任何动作**（不派单、不销毁、不改名）。候选的 sessionId 可直接复制使用：歧义只拦住名字/前缀，id 仍各自可用。
7. **假设** 引用既不是任何会话的 id/前缀，也不是任何会话的名字，**当** 执行 `status` / `wait` / `send` / `respond` / `rename` 时，**则** 以非零退出码失败，stderr 为 `Session not found or not hosted by this daemon: <引用>` 并附一行提示：说明「没有任何 id、id 前缀或名字匹配」并列出本机现存的名字（重打错字时一眼能看出来）。即使引用不是 UUID 形状（名字通常都不是），也必须报这个「未命中」而不是底层 SDK 的 `Invalid session ID format`。
8. **假设** 引用未命中，**当** 执行 `wave daemon destroy <引用>` 时，**则** 保持既有的**幂等 no-op** 语义（退出码 0、输出 `Destroyed session: <引用>`），只额外在 stderr 打印场景 7 的提示——把未命中变成失败会破坏「清理脚本直接调用 destroy 即可」的既有约定。
9. **假设** 用户运行 `wave daemon rename <会话> <新名字>`，**当** 会话存在（本 daemon 托管，或只存在于磁盘且名字可解析）时，**则** 命令经协议的 `renameSession` 写标题（托管中的会话经 agent 内存 + 转录、非托管的直接写转录），输出 `Renamed session: <sessionId> -> <新名字>` 并以退出码 0 结束；此后**旧名字立即失配**（落到场景 7 的未命中提示），新名字立即可用于所有子命令。
10. **假设** 会话在磁盘上有转录（含 `custom-title` 条目）但当前**不在** daemon 的内存注册表里（daemon 重启后、或从未被本 daemon 载入），**当** 用它的名字执行任一子命令时，**则** 名字解析会查磁盘索引（`listAllSessions`）并命中，命令照常工作（attach 语义把它重新载入内存）；**只查 `main` 会话**——子代理转录没有自己的对话可 attach，不得被名字命中。内存里已托管的会话优先：一条同名记录即使还在磁盘索引里，也不会把它变成歧义。
11. **假设** 脚本或调用方（含仓库外消费者）一直用完整 sessionId 调用，**当** 升级到本改动后，**则** 行为逐字不变：完整 id 在所有子命令里照旧精确命中（含重启后从磁盘重新载入的历史会话）；历史会话即使从未命名也仍可用完整 id 寻址，并可在之后用 `rename` 补一个名字。`list` 只是在既有列中**新增** `Name` 列（从未命名显示 `-`），其余列与含义不变，不改变任何既有解析约定。

---

### 用户故事：列出 daemon 托管的会话（优先级：P0）

作为在远端主机检查后台任务进度的用户，我希望 `wave daemon list` 列出当前 daemon 托管的会话（会话 ID、名字、工作目录、状态、消息数），以便找到目标会话并决定查看或续聊哪一条——名字列就是「可以直接拿去当参数」的那一列。

**为什么是这个优先级**：查看进度与继续对话都先要找到会话。会话不归属于某个 daemon 进程——daemon 进程退出/重启（被 kill / 升级重启 / 机器重启）会清空内存注册表，但磁盘上的历史会话转录仍会保留、可随时重新载入。因此「daemon 托管」的准确语义是「当前 daemon 进程内存中 live 的会话」（经 `initialize`/`restoreSession` 载入且仍存活于该进程，即 agentBridge 的会话注册表），`list` 直接暴露该注册表即可，不扫磁盘索引、不需要新增 `listAllSessions` 协议方法，也天然不会列出 daemon 之外的对话（普通 `wave` TUI 创建的会话不在列表中）。

**独立测试**：在 daemon 中创建/恢复两条会话后运行 `wave daemon list`，验证两条会话都出现，且每条含会话 ID、名字、工作目录、状态与消息数；daemon 重启（被 kill / 升级重启 / 机器重启）后运行 `wave daemon list` 显示 No sessions（退出码 0）。

**验收场景**：

1. **假设** daemon 进程内存中托管了多条会话（不同 workdir 下经 `initialize`/`restoreSession` 载入且仍存活），**当** 用户运行 `wave daemon list` 时，**则** 列出当前进程内存中的全部会话，每条显示会话 ID、名字（`Name` 列，从未命名的会话显示 `-`）、工作目录、状态（generating/idle）与消息数，不扫磁盘索引、不列出 daemon 之外的对话。
2. **假设** daemon 托管了多条会话，**当** 用户运行 `wave daemon list` 时，**则** 会话按注册顺序展示（内存态无磁盘索引的 lastActiveAt，不做最后活跃时间排序）。
3. **假设** daemon 重启后（进程内存清空；被 kill / 升级重启 / 机器重启）或尚无任何会话，**当** 用户运行 `wave daemon list` 时，**则** 输出空结果（显示 No sessions），退出码为 0——列表为空符合预期而非错误。
4. **假设** 磁盘上存在历史会话（含 daemon 重启前托管过、或普通 `wave` TUI 创建的会话），**当** 用户运行 `wave daemon list` 时，**则** 这些会话不出现于列表；用户知道 sessionId 时仍可经 `wave daemon status <sessionId>` / `send <sessionId>` attach（`restoreSession` 会重新载入内存），无需依赖 `list` 找回。

---

### 用户故事：查看会话进度与最近消息（优先级：P0）

作为在远端主机检查后台任务进度的用户，我希望 `wave daemon status <sessionId>` 展示指定会话的实时状态（是否正在生成）与最近消息，以便确认任务进展、判断是否可以继续对话。

**为什么是这个优先级**：这是「查看进度」的核心命令；实时状态只能通过 attach（`initialize {restoreSessionId}` → `restoreSession`）获取——restoreSession 会重放 `loadingChange` 快照，`getMessages` 返回全量消息，磁盘索引不提供这两个信息，因此该命令必须走 attach 流程。

**独立测试**：对一条正在生成回复的会话运行 `wave daemon status <sessionId>`，验证输出包含 generating 状态与最近消息文本；对一条空闲会话运行则显示 idle 状态；对一条前台回合已结束但仍有后台任务/子 agent 在跑的会话运行，验证显示 generating（与 `wait` 同一判据，不显示 idle）。

**验收场景**：

1. **假设** 目标会话正在生成回复，**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 命令经 `initialize {restoreSessionId}` + `restoreSession` attach 该会话，依据重放的 `loadingChange` 快照显示 generating（生成中）状态。
2. **假设** 目标会话空闲（未在生成、无排队消息、无后台任务），**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 显示 idle 状态。
3. **假设** 目标会话挂起等待权限审批，**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 状态显示为 waiting for approval（`loadingChange` 保持 loading 即视为未空闲），与桌面端「待确认」语义一致。
4. **假设** 目标会话挂起等待权限审批，**当** 查看最近消息时，**则** 最后一条 assistant 消息含一个冻结在 `stage: "running"` 的 tool 块：有工具名与参数（`name`/`parameters`/`compactParams`），但无 `result`/`success`/`error`/`shortResult`/`timestamp`——这些字段只在工具完成后（`stage: "end"`）写入，无独立的 pending stage；消息形态上「等审批」与「执行中」无法区分，status 须同时列出 `listPendingPermissions` 返回的待审批请求（工具名 + 参数摘要），作为审批态的确凿信号；其中 AskUserQuestion 请求不做单行截断，改为与桌面确认弹窗同构的多行完整渲染——每题一行标题（含题号与 header 标签，如 `Q1 [删除文案] 删除会话后转录…`）、每选项一行（含从 0 起的序号与说明，如 `  0. 更新文案明示可恢复（推荐） — 说明…`），完整展示问题与选项；其余工具的请求仍按单行参数摘要展示。
5. **假设** 会话已有历史消息，**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 经 `getMessages` 拉取并显示最近若干条消息的文本（含用户消息与助手回复，默认只显示最后 1 条，可经 `--lines N` 调整），足以判断任务进展；消息正文完整不截断，因此默认输出必须与历史长度无关地有界。
6. **假设** 指定的 sessionId 不存在于该 daemon，**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 以非零退出码退出并给出明确错误（Session not found or not hosted by this daemon）。
7. **假设** status 命令完成展示后，**当** 命令退出时，**则** 断开与 daemon 的连接（attach 是短暂查看，不常驻），daemon 与目标会话不受影响、继续运行。
8. **假设** 会话历史很长（含一条数千字符的最终汇报）且其后再无新消息，**当** 用户运行 `wave daemon status <sessionId>` 而不传 `--lines` 时，**则** 只渲染最后 1 条消息（输出 `Recent messages (1)`），不因历史消息多而输出随之膨胀；需要更多上下文时显式传 `--lines N`。
9. **假设** 监控脚本每次轮询只关心状态行，**当** 用户运行 `wave daemon status <sessionId> --lines 0` 时，**则** 输出仅含 session 头与 `Status:` 行（不含 `Recent messages` 段与任何消息正文），退出码 0。`--lines 0` 按「不展示消息」处理，不得因 0 为 falsy 而被当作「未传」或退化为展示全部历史（`slice(-0)` 等价于 `slice(0)`，即全量）。`status` 始终是「取一次快照、立刻返回」的契约；需要阻塞等到状态变化（生成中 → 空闲，或挂起审批）时应改用 `wave daemon wait <sessionId>`（见「阻塞等待会话空闲」故事）——`wait` 是该 shell 轮询用法的正式替代，二者的 `--lines` 语义与 `slice(-0)` 守卫完全一致。
10. **假设** daemon 里同时还有**另一个**会话，其 `loadingChange` 在 `status` attach 期间被广播到本连接，**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 命令只采信**本会话**的推送（按信封上的 sessionId 过滤：订阅早于 `initialize`/`restoreSession` 以接住重放快照，过滤在 `initialize` 返回后绑定到本次 attach 的 sessionId），`Status:` 不得被别的会话的忙闲翻转——`status` 是监控脚本的取值入口，一次假 `generating`/假 `idle` 会被下游当成事实。
11. **假设** 目标会话的前台回合已结束（`loading` 为 false），但它派出的后台 bash 任务 / 子 agent 仍在运行（或队列里还有未被主 agent 消费的消息），**当** 用户运行 `wave daemon status <sessionId>` 时，**则** 不得显示 idle（显示 generating，即「未空闲」）——`status` 与 `wait` 对「空闲」使用**同一判据**（`isLoading === false` 且无运行中的后台任务/子 agent 且无待处理消息），因此 `status` 显示 idle 时 `wait` 必然立刻退 0、`status` 显示 generating 时 `wait` 仍在阻塞；否则监控脚本会读到「`status` 说 idle、`wait` 却一直不返回」这种自相矛盾的取值（场景 2 括注里的「无后台任务、无排队消息」正是这一判据的一部分）。
12. **假设** 目标会话在磁盘上有转录（首行 `{"type":"metadata","workdir":…}` 记录了创建目录），而 daemon 已经重启过（被 kill / `wave daemon stop` / 升级重启 / 机器重启，内存注册表清空），**当** 用户从**任意目录**运行 `wave daemon status <sessionId>` 时（会话的创建目录、它的仓库根、或与该会话无关的目录都一样），**则** 重托管出来的会话以**转录记录的创建目录**为工作目录——`Working directory:` 与重启前一致，不得用本次客户端的 cwd 顶替。对 `create --worktree` 建出来的会话，这意味着重启后 `send` 的回合仍在 worktree 里执行（`Bash` 的 `pwd` 仍输出 worktree 路径）、`destroy --remove-worktree` 仍能定位并移除该 worktree 与其分支，**worktree 隔离不因重启而静默失效**。`status` / `wait` / `send` / `respond` / `abort` 与桌面端、插件端的 `initialize {restoreSessionId}` 重托管走同一条规则（见「边界情况」）。
13. **假设** 会话记录的创建目录已被手工删除（worktree 被 `rm -rf`、项目目录被移走），**当** 用户运行 `wave daemon status <sessionId>` 重托管它时，**则** 退回本次客户端的 cwd（唯一剩下的锚点），并在日志里记录一条 warn（含 sessionId、记录的目录与退回的目录）——attach 不失败、不崩溃，但降级必须留痕，不得静默按客户端 cwd 运行。

---

### 用户故事：阻塞等待会话空闲（优先级：P0）

作为在远端主机等后台会话收尾的用户，我希望 `wave daemon wait <sessionId> [--lines N] [--from-busy] [--timeout <秒>]` 阻塞盯住指定会话，等它空闲（或挂起等待审批）就退出，并在退出时把最终快照（与 `status` 同格式，含最后一条汇报）打到 stdout，以便用一条命令（`msg=$(wave daemon wait <id>)`）替代仓库外自建的 shell 轮询脚本取汇报——单进程、退出码即契约、跨传输（`ssh <host> wave daemon wait ...` 亦可用）。

**为什么是这个优先级**：这是「盯会话」的正式入口。`status` 是「一次性快照、立刻返回」的契约（很多脚本依赖它），不能改成 `status --watch`；而「等到空闲」此前只能由调用方自建 shell 轮询（`while ...; wave daemon status <id> --lines 0; sleep 30; done`），既有轮询延迟、又把等待逻辑散落在每个调用方。`loadingChange` 本就由 daemon 推送（`status` 即靠订阅它判生成中），因此「生成中 → 空闲」可由推送驱动做到零轮询；**只有两类事实施信不了推送**：权限审批（不推送，只能查 `listPendingPermissions`，spec：单凭消息无法区分等审批与执行中）与会话是否仍存活（销毁会话虽会伴随一次 `loadingChange:false` 推送——那是 destroy 内部 abort 的副产物——但 `loading:false` 与「本轮生成结束」完全同形，正是不能采信的那类信号，且只在销毁那一刻发生一次，之后不会再有任何事件），二者共用同一个低频兜底查询 tick（默认 2 秒）——这是「去问没有推送通道的事实」，不是「每 N 秒轮询一次 status」那种状态轮询。会话挂起等待审批时 `loading` 保持 true（等同未空闲），若不单独识别就会永远等下去——因此挂起审批是「立刻返回」的独立终态（退出码 3），而不是继续等待；同理，被另一个客户端 `destroy` 掉的会话既不会空闲也不会等审批：采信那次 `loadingChange:false` 会**误报「已完成」**，不采信则再无事件可等、**永久挂住**——两条都要靠查注册表才能避免。

**推送必须先按 sessionId 过滤**：daemon 把每条会话级通知广播给**所有**已连接客户端，只在信封上标注 `sessionId`，多路分解是客户端的事（一个连接承载多个会话正是 desktop 远端 / vscode / JetBrains 的常态，host 侧早有 `NotificationRouter` 按 sessionId 丢弃未注册会话的通知）。所以 `wait` / `status` 的每个订阅（`loadingChange` / `userMessageAdded` / `assistantMessageAdded`）都必须先过滤再写本地状态，否则**另一个会话本轮结束**（`loadingChange:false`）会把正在等待的会话判成空闲、**另一个会话开始生成**（`loadingChange:true`）会替 `--from-busy` 满足「观察到忙」。过滤后 `loadingChange` 只作唤醒信号，**空闲与否一律读注册表**（与存在性检查同一次查询，判定与那次查询自洽），`--from-busy` 的「忙」同样只认本会话：本会话的 `loadingChange:true`，或注册表里该会话的 `isLoading` 为 true；另一类证据「忙已经结束」只读本会话的转录（最新一条消息是 assistant，见场景 5），同样与别的会话无关。

**idle 的判据与 `wave -p`（print mode）逐条对齐：三项同时为假才算空闲**：`isLoading === false` **且** 无运行中的后台任务/子 agent（SDK `hasRunningBackgroundWork`）**且** 无待处理消息（SDK `hasPendingMessages`）。只看 `isLoading` 会把「主 agent 已结束本回合、但它派出去的后台 bash 任务或子 agent 还在跑」判成空闲并立刻退 0 报「已完成」（真实发生过：主 agent 把子调研 `run_in_background` 丢出去之后本回合即结束，`isLoading` 随即翻 false，后台任务的通知要**之后**才到达并开新一轮回合）。第三项 `hasPendingMessages` 是 **TOCTOU 防线**：最后一个后台任务翻成 `completed` 时，它的完成通知尚未被主 agent 取走（前两项此刻都已是假），而那条通知马上会触发新一轮回合——只看前两项会在这一瞬间假报完成（`print-cli` 的等待循环正是为堵这个窗口同时检查三项）。daemon 在 `listDaemonSessions` 的注册表条目里把这三项一并透出，`wait` 每次唤醒后重读注册表判定；后台任务起止时 daemon 也会推送 `backgroundTasksChange`（同样按 sessionId 过滤），与 `loadingChange` 一并作为本会话的唤醒源，保证「后台任务开跑/跑完」这类状态跃迁不会等到兜底 tick 才被发现。

**订阅早于 attach、过滤在 attach 后绑定**：订阅必须早于 `initialize`/`restoreSession`（attach 重放的 loading 快照就是 settle 现场），而 `sessionId` 要等 `initialize` 返回才知道，因此过滤在 `initialize` 与 `restoreSession` 之间绑定；绑定前不会有本会话的推送，直接丢弃是正确行为。无 `sessionId` 的通知是全局通知（如 `authUrl`），不属于任何会话，照常放行。

**独立测试**：对一条空闲会话运行 `wave daemon wait <sessionId>`，验证立即以退出码 0 退出且 stdout 为快照；对一条「生成中 → 随后空闲」的会话运行，验证命令在空闲推送到达后才退出、stdout 含最后一条消息；对一条挂起 Bash 审批（及一条挂起 AskUserQuestion）的会话运行，验证立即以退出码 3 退出并打印待审批清单；对不存在的 sessionId 运行，验证退出码 1；对空闲会话加 `--from-busy` 再触发「忙 → 闲」，验证命令不因调用瞬间的 stale 快照提前退出；对一条「回合已经结束、attach 时注册表就报空闲」的会话（`send` → 等回合跑完 → `wait --from-busy`）验证命令立刻以退出码 0 退出、不挂到 `--timeout`，而对一条「user message 已落库、本轮回复尚未产生」的空闲会话验证 `--from-busy` 继续持住（不误判为「忙已结束」），直到回复出现才退 0；对一条等待中的会话在另一客户端 `destroy` 后运行，验证命令以退出码 1 退出（既不挂住、也不因随后的 idle 推送误报退出码 0），而对「另一个会话」被销毁的情况验证等待不受影响、照常等到空闲退出 0；对一条正在等待的会话注入**另一条会话**的 `loadingChange:true` 与 `loadingChange:false`，验证命令既不退出、`--from-busy` 也不被满足，直到目标会话自己空闲才以退出码 0 退出且快照与 `status --lines N` 逐字节一致；对**目标会话自己**先推 `false` 再推 `true`（注册表始终为生成中）的情况，验证命令不 settle；对一条正在等待的会话在另一客户端**换键**（`sessionIdChange`，如 `clearMessages`）后运行，验证命令继续盯住同一会话、不报「已不存在」，在换键后的会话空闲时以退出码 0 退出且快照的 `Session:` 行是新 id（`send --wait` 期间换键同理：验证仍能拿到回复、不假报超时）；对一条正在等待的会话在另一客户端 `updateConfig` **就地重建**期间（旧 agent 销毁尚未结束）运行，验证命令不退出、注册表仍列出该会话且 `isLoading` 为 true、写类请求被拒绝而读类请求照常，重建完成后以退出码 0 退出；重建失败时验证该会话不再出现在注册表中且命令以退出码 1 退出；对一条前台回合已结束（`loading` 为 false）但**仍有后台 bash 任务/子 agent 在跑**的会话运行 `wait`（并另跑一次带 `--from-busy` 的），验证命令不退 0、也不在调用瞬间就退 0，直到后台任务结束且主 agent 处理完其完成通知、后续回合也完结，才以退出码 0 退出并打印**后续回合**的最终快照；对「后台任务刚翻 `completed`、完成通知尚未被主 agent 取走」的瞬间验证同样不退 0（TOCTOU）；对本来就没有后台任务的普通空闲会话验证仍照常立刻退 0、照常被 `--from-busy` 接受（别改过头）。

**验收场景**：

1. **假设** 目标会话在命令调用时已空闲（无挂起审批），**当** 用户运行 `wave daemon wait <sessionId>` 时，**则** 命令立即（不等待、不挂起）以退出码 0 退出，并在 stdout 打印与 `wave daemon status <sessionId> --lines N` 完全一致的最终快照（`Session:` / `Working directory:` / `Status: idle` + `Recent messages`）——「调用时已空闲就立刻返回」优先于消除竞态。
2. **假设** 目标会话正在生成回复，**当** 用户运行 `wave daemon wait <sessionId>` 时，**则** 命令订阅 daemon 推送的 `loadingChange`（订阅早于 `initialize`/`restoreSession`，以接收 attach 时重放的 loading 快照，与 `status` 同一姿势；订阅只认本会话的 sessionId，见「推送必须先按 sessionId 过滤」）并阻塞，直到本会话空闲才以退出码 0 退出；等待期间不得轮询 `status`（生成→空闲这一路必须推送驱动）。推送只作**唤醒**：每次醒来都读一次注册表（与存在性检查同一次查询）拿权威 `isLoading`，「空闲」由它判定而非由单条推送判定，因此同一会话的瞬时抖动（如 abort 清掉 loading 后队列立刻重派下一轮，先 `false` 后 `true`）不会把仍在生成的会话判成空闲。
3. **假设** 目标会话挂起等待权限审批（`loading` 保持 true，消息中该工具块冻结在 `stage: "running"`，单凭消息无法与执行中区分），**当** 用户运行 `wave daemon wait <sessionId>` 时，**则** 命令在低频兜底查询（默认 2 秒一次，不得快于 1 秒，不在本地 socket 上忙轮询）发现待审批请求后立刻返回、不继续等待：打印最终快照（`Status: waiting for approval` + 与 `status` 同构的待审批清单，AskUserQuestion 多行完整渲染、其余工具单行参数摘要）并以退出码 3 退出（用户 `respond` 后可重新 `wait`）。
4. **假设** 目标会话已生成完毕（`loading` 转为 false）且此刻恰有挂起审批，**当** 命令判定「已空闲」时，**则** 命令须先查一次 `listPendingPermissions` 再决定：有待审批则以退出码 3 退出并打印待审批清单，无待审批才以退出码 0 退出——避免 loading 刚转 false 时的竞态把挂起会话误判为已完成（待审批优先于空闲）。
5. **假设** 用户传入 `--from-busy`，**当** 命令调用时会话空闲、随后才出现「忙 → 闲」时，**则** 命令必须先取得**「那一轮忙确实发生过」的证据**才接受空闲，不得因调用瞬间的 stale `loading:false` 快照提前以退出码 0 退出——用于消除紧跟 `wave daemon send`（异步派单，turn 可能尚未开始）之后立刻 `wait` 的竞态。证据有**两类**，任一成立即可接受空闲：① **观察到过忙**（只认**本会话**）——attach 时重放的 loading 快照为 true、等待期间收到本会话的 `loadingChange:true`，或某次注册表查询里本会话的 `isLoading` 为 true（注册表里「非空闲」即忙：只跑后台任务/队列里压着完成通知同样算）；② **忙已经结束**——注册表读到空闲时，本会话转录里**最新一条消息是 assistant**，即所有已派发的 user message 都已有回复（回复、工具调用、以及失败回合结尾的 notice 都落在 assistant 消息里），那一轮忙在 attach 之前或之后已经跑完。**缺少第 ② 类会退化成「忙开始了并结束 ⇒ 永不接受空闲」**：第 ① 类的三种信号都要求 waiter 与「忙」在时间上**重叠**，而「先 `send`、隔几秒再 `wait --from-busy`」（取委派汇报最常见的写法）时忙早已结束，`sawBusy` 永远是 false，`idle` 永远不被接受，`--timeout` 默认为无限 ⇒ 永久挂起（issue #2744）。反过来，**最新一条消息是 user（本轮回复还没出现）或会话没有任何消息时不得接受空闲**——那正是「已派发但尚未开始/尚未产出」的形状，也就是本判据要挡的假空闲，因此第 ② 类不会把 `--from-busy` 改成 `--no-from-busy`。**为什么用转录而不是注册表里的回合序号/最近回合完成时刻**：要识别的是「忙已经结束」这个**已经过去**的事实，而 attach 时取的序号基线只能识别「attach 之后结束的回合」，对「attach 之前就结束」的回合恒不成立（正是本场景要修的形态）；且序号/时间戳要新增注册表字段，daemon 是常驻进程、升级 CLI 不会重启它，新 CLI 打到旧 daemon 上只能读到 undefined 并退回旧行为，而转录读取不需要任何新的线上字段；会话被重新托管（daemon 重启后 attach 从磁盘重建 agent）时内存里数出来的序号会归零，转录则照样能回答。判定结果按同一轮注册表查询里的 `messageCount` 记忆化，持住等待时不会每 2 秒重复拷一份长转录。**其它会话**的 `loadingChange:true` 不算观察到忙：daemon 会把别的会话的推送也广播过来，若采信它，紧跟 `send` 之后的 `wait` 会在目标会话尚未开始生成时就接受「忙已出现 + 现在空闲」而以退出码 0 假报完成。
6. **假设** 用户传入 `--timeout <秒>`，**当** 到点仍未达「空闲」或「挂起审批」时，**则** 命令以退出码 1 退出并在 stderr 给出明确文案（含等待秒数与 sessionId），不无限期挂起；不传 `--timeout` 时默认无限等待。
7. **假设** 指定的 sessionId 不存在于该 daemon，**当** 用户运行 `wave daemon wait <sessionId>` 时，**则** 以退出码 1 退出并给出明确错误（Session not found or not hosted by this daemon），与其它子命令一致（并销毁 `initialize` 静默创建的空会话）；daemon 连不上时同样以退出码 1 退出。
8. **假设** 用户传入 `--lines N`（默认 1，与 `status` 对齐），**当** 命令退出打印最终快照时，**则** 只渲染最近 N 条消息；`--lines 0` 只打印 session 头与 `Status:` 行、不含 `Recent messages` 段与任何消息正文（复用 `status --lines 0` 的语义与 `slice(-0)` 守卫，不重写）。
9. **假设** wait 命令完成（退出码 0 / 1 / 3）后，**当** 命令退出时，**则** 断开与 daemon 的连接（attach 是短暂访问，不常驻），daemon 与目标会话不受影响、继续运行；stdout 只承载最终快照（便于 `msg=$(wave daemon wait <id>)` 直接捕获汇报），过程中的进度提示（如等待中）走 stderr。
10. **假设** 等待期间目标会话被另一个客户端 `wave daemon destroy` 销毁（daemon 进程仍存活、socket 未断；销毁会伴随一次 `loadingChange:false` 推送，但它与「本轮生成结束」同形，不构成「会话已消失」的可信信号），**当** 命令在下一次低频兜底查询中发现该 sessionId 已不在 daemon 的 live 注册表中时，**则** 命令不得继续等待（此前会永久挂住）——以退出码 1 退出并在 stderr 给出明确文案（`Session <sessionId> no longer exists (destroyed while waiting)`）；stdout 不得打印任何快照。**不新增退出码**：「会话已被销毁」本来就属于「sessionId 不存在」这一类，退出码契约仍是 `0` = 空闲 / `1` = 错误（含会话已不存在）/ `3` = 等待审批。判定顺序必须是**存在性 → 挂起审批(3) → 空闲(0) → 超时(1)**，存在性放最前：销毁期间 destroy 内部的 abort 会把该会话的 loading 清掉，于是「注册表里还在」与「这条会话已经空闲」会同时成立，若先判空闲就会为一条正在被销毁的会话**假报成功 0**——谎报完成比挂住更糟。存在性检查与权威 `isLoading` 取自**同一次注册表查询**，判定与那次查询自洽（不会出现「用上一轮读到的忙闲去匹配这一轮的存在性」）。存在性检查与会话审批共用同一个早已存在的 2 秒低频兜底 tick（见「为什么是这个优先级」），`status` 仍是「取一次快照、立刻返回」，`wait` 的生成→空闲这一路仍必须推送驱动。**daemon 侧的配套保证**：`destroy` 先摘掉注册表条目、再 `await` agent 销毁（销毁内部的 abort 推送因此发生在条目已摘除之后），所以整个销毁窗口内该会话对 `status` / `wait` / `send` 等一律按「已不存在」处理，客户端读不到「条目仍在 + 已空闲」这个组合——上面的判定顺序是纵深防御（同样适用于从磁盘重新托管、attach 重放等路径），而不是依赖销毁窗口的时序。
11. **假设** 等待期间被销毁的是**另一个**会话（目标会话仍在 live 注册表中），**当** 命令复查注册表时，**则** 只按「目标 sessionId 是否仍在注册表」判定，其它会话的销毁不影响本次等待：命令继续阻塞，直至目标会话自身空闲（退出码 0）或挂起审批（退出码 3）。
12. **假设** 命令调用时目标会话已空闲且确实存在于 live 注册表，**当** 命令做第一次存在性检查时，**则** 必须照常以退出码 0 立刻退出（存在性检查不得把「正常空闲」误判为「会话不存在」——检查的是 live 注册表里有没有这个 sessionId，与会话忙闲无关）。
13. **假设** daemon 里同时还有**另一个**会话在活动，其 `loadingChange`（先 true 后 false）在等待期间被广播到本连接，**当** 目标会话仍在生成回复时，**则** 命令必须继续阻塞（不得退出、stdout 不得打印任何快照），且这两条推送**不得**替 `--from-busy` 满足「观察到忙」——目标会话自己空闲后（本会话的 `loadingChange:false`，或注册表 `isLoading` 转 false）才以退出码 0 退出，stdout 快照与 `wave daemon status <sessionId> --lines N` 逐字节一致。**不认推送也意味着不能省掉唤醒**：过滤后的推送只用于唤醒，空闲一律读注册表，因此过滤不会让 wait 漏掉目标会话自己的状态变化。
14. **假设** 等待期间目标会话被**换了 sessionId**（同一 daemon 会话换键：会话内 `clearMessages` 铸出新 id、按另一个 id `initializeFromSession`，或 `updateConfig` 重建时无法恢复原转录——daemon 会广播 `sessionIdChange`，信封是旧 id、载荷是新 id，并把注册表条目一并挪到新 id），**当** 命令收到该通知时，**则** 命令必须把跟踪的 sessionId **重绑到新 id**（过滤器与后续所有注册表查询、快照读取都用新 id）继续盯**同一个会话**：换键不是销毁，不得因此以退出码 1 报「Session <旧 id> no longer exists」——此后该会话空闲/挂起审批时照常以 0/3 退出，stdout 快照的 `Session:` 行是新 id。存在性判定仍排在判定序最前，只是查询用的 id 已随换键更新。**以旧 id 发出、在换键之后才被答复的读请求不算证据**：daemon 是先写通知再挪注册表条目，但一个早于换键发出的请求可能到换键之后才被处理，其答复已经描述不了任何东西（会给出「旧 id 不存在」或「Session not found」）——这类答复必须丢弃并改按新 id 重读，否则一条活着的会话又会被误报成「已不存在」。无信封的 `sessionIdChange`（会话创建过程中发出，此时其上下文尚无 id）不参与重绑，attach 回复里的 id 才是权威。**已知边界**：换键若恰好落在 attach 握手中（`initialize` 与随后的 `restoreSession` 之间），attach 本身会以「Session not found」退出 1——那是 attach 语义的既有缺口、对所有子命令一致，不属于本规格覆盖的判定逻辑。
15. **假设** 等待期间目标会话被**就地重建**（另一客户端 `updateConfig`：先销毁旧 agent、再按新配置重建，会话本身没有被销毁），**当** 命令在重建窗口内复查注册表时，**则** 该会话必须仍在注册表中，且**不得**被读成「条目在 + 未生成」（重建期间它的 agent 正在被替换，旧 agent 的 `isLoading` 已随 abort 清掉，与「已空闲」无关）——命令继续阻塞；重建完成后按新 agent 的忙闲照常判定（空闲则退出码 0 并打印快照）。重建**失败**（销毁或重建抛错）时不留下「可达但已坏死」的半死条目：该会话从注册表移除，命令照常以退出码 1 报「`Session <sessionId> no longer exists`」。重建窗口内的读类请求（`getMessages`、`getMcpServers`、`getSlashCommands` 等）仍照常返回，看到的是旧 agent 的同一份转录；**写类请求**（`sendMessage`、`abortMessage`、`setPermissionMode`、`rewindToMessage`、`compact`、`clearMessages` 等）一律拒绝并给出可重试的明确错误（消息发往即将被销毁的 agent 会静默丢失），把另一条会话 restore 进即将被销毁的 agent 同样拒绝。
16. **假设** 目标会话的前台回合已结束（注册表 `isLoading` 为 false），但它派出的**后台 bash 任务 / 子 agent 仍在运行**（SDK `hasRunningBackgroundWork` 为 true），或队列里还压着尚未被主 agent 消费的**后台任务完成通知**（SDK `hasPendingMessages` 为 true），**当** 用户运行 `wave daemon wait <sessionId>`（无论是否传 `--from-busy`）时，**则** 命令**不得**判成空闲退出——「空闲」的判据与 `wave -p`（print mode）一致，三项同时为假才算：`isLoading === false` **且** 无运行中的后台任务/子 agent **且** 无待处理消息。第三项堵住 TOCTOU：最后一个后台任务翻成 `completed` 时其完成通知尚未被取走，前两项此刻已全为假，而该通知马上会开新一轮回合——这一瞬间也不得退 0。因此这种会话要一直等到后台任务结束、主 agent 处理完通知并结束后续回合，才以退出码 0 退出并打印该**后续回合**的最终快照。唤醒同样事件驱动：除本会话的 `loadingChange` 外，daemon 在后台任务起止时推送的 `backgroundTasksChange` 也是本会话的唤醒源（同样先按 sessionId 过滤），waiter 被唤醒后重读注册表判定；低频兜底 tick 只是兜底，不得退化成高频轮询。**故意留着的长跑后台任务**（例如会话里长期挂着一个 dev server）会让 `wait` 一直等下去——这是预期行为，这种会话必须显式传 `--timeout`（见场景 6）。`send --wait` 不适用本判据：它按「自己那条 user message 的 id → 之后的回复」收尾，与空闲位无关，本轮不改。

---

### 用户故事：响应会话挂起的权限审批（优先级：P0）

作为在远端主机驱动后台会话的用户，我希望 `wave daemon respond <sessionId> <requestId> [--allow|--deny] [--answer <答案JSON|选项序号>] [--rule <规则>] [--mode <模式>]` 处理会话挂起的权限请求（允许/拒绝、回答提问、记住规则、切换权限模式），以便推进卡在等待审批的会话。

**为什么是这个优先级**：等待审批的会话会一直保持 loading（等同未空闲），不处理就无法继续；协议已有 `permissionResponse` 通知方法（客户端 → 服务端，requestId 进程内全局唯一，见 protocol.ts / agentBridge.ts），无需新增协议方法，纯 CLI 封装即可解锁。审批决策并非单一 allow/deny——`PermissionDecision` 含 behavior/message/newPermissionMode/newPermissionRule 四个字段（桌面端按工具类型组合：EnterPlanMode 附带 `newPermissionMode:"plan"`、AskUserQuestion 用 message 携带答案 JSON、Bash 可带 `newPermissionRule`），命令须按工具智能补全并与桌面端语义一致。

**独立测试**：对一条挂起 Bash 审批的会话运行 `wave daemon respond <sessionId> <requestId> --allow`，验证工具继续执行、会话恢复生成；对一条挂起 AskUserQuestion 的会话运行 `--answer '{"问题":"答案"}'` 或按 `wave daemon status` 渲染的选项序号运行 `--answer "0"`（多题逗号分隔，如 `--answer "1,0"`），验证答案送达且等价；对 EnterPlanMode 运行 `--allow`，验证自动附带 plan 模式切换。

**验收场景**：

1. **假设** 目标会话挂起 Edit/Bash/Write/mcp 等常规工具审批，**当** 用户运行 `wave daemon respond <sessionId> <requestId> --allow` 时，**则** 命令发送 `permissionResponse` 通知（`{requestId, decision:{behavior:"allow"}}`），工具继续执行、会话恢复生成。
2. **假设** 用户运行 `wave daemon respond <sessionId> <requestId> --deny [--reason "原因"]` 时，**则** 发送 `{behavior:"deny", message}`，工具返回「operation denied」错误结束该工具，会话回到空闲。**带不带 `--reason` 决定这一轮还继不继续**：给了 `--reason` 时只是拒绝这一次工具调用、模型收到这段理由继续（远控页「发送反馈」是同一条语义）；**不给 `--reason` 时等同用户在界面上关掉了确认卡**，daemon 在把拒绝交回工具之后**一并中止本轮**（`agent.abortMessage()`），与桌面端 / VS Code / JetBrains 关闭同一张卡的结果一致（判据见 `ui/confirm-ui.md` 场景 2 / 5，Claude Code 的 `cancelAndAbort` 也是「无 feedback 就 abort 整轮」）。
3. **假设** 目标会话挂起 EnterPlanMode 审批，**当** 用户运行 `wave daemon respond <sessionId> <requestId> --allow` 时，**则** 命令按工具智能补全为 `{behavior:"allow", newPermissionMode:"plan"}`，与会话的权限模式切换为 plan（与桌面端行为一致，无需用户显式传 `--mode`）。
4. **假设** 目标会话挂起 AskUserQuestion 审批，**当** 用户运行 `wave daemon respond <sessionId> <requestId> --answer '{"问题":"答案"}'` 时，**则** 发送 `{behavior:"allow", message: JSON.stringify(答案对象)}`，如同桌面端填写答案后确认；若只传 `--allow` 未传 `--answer`，命令报错提示需要提供答案。
5. **假设** 用户运行 `wave daemon respond <sessionId> <requestId> --allow --rule "Bash(ls)"` 时，**则** 决策附带 `newPermissionRule`，该规则被持久化为允许规则、后续同类调用不再询问（与桌面端「不再询问」语义一致）。
6. **假设** 用户运行 `wave daemon respond <sessionId> <requestId> --allow --mode acceptEdits` 时，**则** 决策附带 `newPermissionMode`，会话权限模式切换为 acceptEdits（后续 Edit/Write 不再询问，与桌面端「自动接受修改」语义一致）。
7. **假设** 指定的 requestId 不存在（已被其他客户端处理或已过期），**当** 用户运行 respond 时，**则** 命令提示「Request not found or already handled」并以非零退出码退出（服务端对未知 requestId 静默忽略，命令应先行校验避免误导）。
8. **假设** 指定的 sessionId 不存在于该 daemon，**当** 用户运行 `wave daemon respond <sessionId> <requestId> --allow` 时，**则** 以非零退出码退出并给出明确错误（Session not found or not hosted by this daemon），不发送任何通知。
9. **假设** respond 命令完成（成功或失败）后，**当** 命令退出时，**则** 断开与 daemon 的连接；会话恢复生成或回到空闲，不因客户端退出而终止。
10. **假设** 目标会话挂起 AskUserQuestion 审批、`wave daemon status` 已多行渲染题目与带序号的选项，**当** 用户运行 `wave daemon respond <sessionId> <requestId> --answer "1,0"`（逗号分隔的选项序号，第 i 个数字 = 第 i 题的选项序号、从 0 起，与 status 渲染的序号一致）时，**则** 命令将序号映射为该题对应选项的 label，构造与桌面端一致的答案对象（key=问题原文、value=选项 label；multiSelect 题取 label 数组）并经 `{behavior:"allow", message: JSON.stringify(答案对象)}` 送达；序号数量与题目数不符、含非数字或越界时以非零退出码报错并提示合法范围；`--answer` 为合法 JSON 对象（key=问题原文）时仍按既有格式解析（向后兼容），仅 JSON 解析失败或非对象内容才走序号解析。

---

### 用户故事：向会话注入消息派单（优先级：P0）

作为在远端主机派单后台任务的用户，我希望 `wave daemon send <sessionId> <消息>` 默认以异步派单方式向指定会话注入一条用户消息并立即返回（发完即退，不等待回复、不输出回复文本），需要同步收尾时再用 `--wait <秒>` 等待该消息对应的回复完成并输出助手最终回复，中途要换方向时用 `--now` 立即发送（中断当前轮并让这条先起跑），以便不打开完整 UI 即可驱动后台 agent 继续工作。

**为什么是这个优先级**：这是「继续对话/派单」的核心命令，也是用户「本地电脑关机后从另一台机器驱动 daemon 会话」场景的最终诉求；派单方（如主代理对委托会话转达消息）是 fire-and-forget 心智——消息送达即完成，进度用 `status` 盯——同步等待语义（默认 600 秒超时）反而让每条派单都阻塞到超时才返回，因此默认改为异步派单，`--wait <秒>` 保留显式等待能力（复用已验证的 attach → `sendMessage` → 流式通知 → `loadingChange:false` 收尾流程，非交互式运行便于脚本调用）。

**独立测试**：对一条空闲会话运行 `wave daemon send <sessionId> "继续"`（不带 `--wait`），验证会话收到该消息、命令立即以退出码 0 退出且不输出回复文本；对空闲会话运行 `--wait 5`，验证命令等待该消息对应的回复完成后输出最终回复文本再退出；对正在生成中的会话发送则消息进入队列、`--wait` 模式等待该消息对应的回复完成后退出。

**验收场景**：

1. **假设** 目标会话空闲、用户未传 `--wait`，**当** 用户运行 `wave daemon send <sessionId> "继续"` 时，**则** 命令经 attach 后调用 `sendMessage` 注入消息，注入成功即视为送达并立即返回：stdout 输出派单确认（`Sent message to session: <sessionId>`）、退出码为 0，不等待回复、不输出助手回复文本——send 默认是异步派单（fire-and-forget），后续进度经 `wave daemon status` / `wave daemon list` 查看。
2. **假设** 目标会话正在生成中、用户未传 `--wait`，**当** 用户运行 `wave daemon send <sessionId> "消息"` 时，**则** 消息按现有队列语义入队等待，命令同样在注入成功后立即返回（退出码 0），不等待该消息的回复完成。
3. **假设** 用户传入 `--wait <N>`（N 为秒数）且目标会话空闲，**当** 运行 `wave daemon send <sessionId> "继续" --wait 300` 时，**则** 命令注入消息后持续等待，直到该条消息对应的助手回复完成（订阅 `userMessageAdded` / `assistantMessageAdded` / `loadingChange`，按消息 ID 对应——前一轮次的 stale `loading:false` 不会提前结束等待），stdout 输出该条消息对应的助手最终回复文本（与 `wave -p` 的纯净输出一致，不含子代理内部信息与流式杂讯），退出码为 0。
4. **假设** 用户传入 `--wait <N>` 且目标会话正在生成中，**当** 运行 send 时，**则** 消息入队等待，命令持续等待直到该消息对应的回复完成后输出最终回复（与场景 3 同一套消息 ID 对应逻辑）。
5. **假设** 用户传入 `--wait <N>` 且目标会话挂起等待权限审批，**当** 等待超过 N 秒仍未收到回复时，**则** 命令以非零退出码退出（不无限期挂起），并提示「Session is waiting for permission approval; handle it with `wave daemon respond <sessionId> <requestId>` and retry」。
6. **假设** 用户传入 `--wait <N>` 且 N 秒内既无回复也无挂起审批（如模型卡死），**当** 命令超时时，**则** 以非零退出码退出并提示 `Timed out waiting for a reply (<N>s), no assistant reply received`。
7. **假设** 指定的 sessionId 不存在于该 daemon（无论是否传 `--wait`），**当** 用户运行 `wave daemon send <sessionId> "消息"` 时，**则** 以非零退出码退出并给出明确错误，不注入任何消息。
8. **假设** send 命令完成或失败退出后，**当** 命令结束时，**则** 断开与 daemon 的连接，会话在 daemon 中继续存活、不因客户端退出而终止（与 attach 语义一致；异步派单模式下回复仍在 daemon 中照常生成，可用 `status` 查看）。
9. **假设** 用户传入 `--wait <N>` 且等待期间回复被中断（如另一客户端对该会话运行 `wave daemon abort`，最终 assistant 消息只有 reasoning、无正文），**当** 命令收尾时，**则** 命令明确提示已中断（stderr 输出「Message aborted before producing a reply」）并以非零退出码退出，而不是静默以退出码 0 退出且无输出。
10. **假设** 目标会话正在生成、用户传入 `--now`，**当** 运行 `wave daemon send <会话> "改个方向" --now` 时，**则** 命令经协议 `sendMessage`（携带 `force: true`，与桌面端 / IDE 的「立即发送」同一条路径，而不是 CLI 侧自己「先 abort 再 send」）中断当前轮——被打断那轮未完成的产出丢弃、不再产生回复正文，这条消息立刻成为下一个起跑的回合（`status` 仍显示 `generating`，最新一条 user 消息是这条）。
11. **假设** 队列里已有更早排队的用户消息，**当** 用户对同一会话运行 `--now` 发送时，**则** 队列里其余消息**一条都不丢**、顺序不变，并在这一轮结束后按原序照常起跑；`--now` 只中断当前轮、只让自己这条插到最前。
12. **假设** 用户不带 `--now`，**当** 目标会话正在生成时运行 `wave daemon send` 时，**则** 行为与今天一致：消息入队排队、当前轮跑完才生效，且协议参数里**不出现** `force` 字段（默认路径不得悄悄变成中断）。
13. **假设** 用户同时传入 `--now` 与 `--wait <N>`，**当** 命令等待回复时，**则** 等到的仍是「这条消息」对应的回复（既不是被打断那轮的，也不是队列里更早消息的），stdout 输出该回复文本后以退出码 0 结束。

---

### 用户故事：中断会话正在生成的消息（优先级：P0）

作为在远端主机驱动后台会话的用户，我希望 `wave daemon abort <sessionId>` 中断指定会话正在生成的回复（含子代理与 bash 命令），以便在模型走偏、回复过长或需要及时止损时打断当前生成，而不必等待其自然完成。

**为什么是这个优先级**：这是「控制后台会话」的核心能力——`send` 能注入消息但无法打断；协议层已有 `abortMessage` 方法（agentBridge 已实现：统一中断 AI 消息、bash 命令、slash 命令与子代理；排队中的用户消息默认保留并在中断后续跑，见 protocol.ts / agentBridge.ts），只缺 CLI 封装。中断是幂等操作——在空闲会话上调用是安全 no-op，命令仍成功返回，因此无需校验会话是否正在生成，`abort` 是短暂的 attach 访问、随用随断。

**独立测试**：对一条正在生成回复的会话运行 `wave daemon abort <sessionId>`，验证会话停止生成回到空闲、命令输出确认并以退出码 0 结束；对一条空闲会话运行同一命令，验证命令同样成功退出（幂等 no-op）且不报错。

**验收场景**：

1. **假设** 目标会话正在生成回复（含子代理运行中），**当** 用户运行 `wave daemon abort <sessionId>` 时，**则** 命令经 attach（`initialize {restoreSessionId}` + `restoreSession`）后调用协议 `abortMessage` 方法，会话中断当前生成（含子代理）回到空闲，命令输出确认信息并以退出码 0 结束。中断只中止当前轮：**排队中的用户消息不丢弃**，中断后队列自行续跑（这也正是「打断并立刻换方向」要用 `send --now` 而不是 `abort` + `send` 的原因——否则已排队的消息会抢在那条纠正前面起跑）。
2. **假设** 目标会话空闲（未在生成），**当** 用户运行 `wave daemon abort <sessionId>` 时，**则** 中断是幂等 no-op，命令仍输出确认信息并以退出码 0 结束，不报错。
3. **假设** 指定的 sessionId 不存在于该 daemon，**当** 用户运行 `wave daemon abort <sessionId>` 时，**则** 以非零退出码退出并给出明确错误（Session not found or not hosted by this daemon），不调用中断。
4. **假设** abort 命令完成（成功或失败）后，**当** 命令退出时，**则** 断开与 daemon 的连接（attach 是短暂访问，不常驻），会话在 daemon 中继续存活、不因客户端退出而终止；中断不清除已完成的对话历史，也不丢弃排队中的用户消息，只打断进行中的生成。

---

### 用户故事：销毁会话（优先级：P0）

作为在远端主机清理后台任务的用户，我希望 `wave daemon destroy <sessionId>` 销毁 daemon 中托管的指定会话（幂等，可加 `--remove-worktree` 连同会话所在 git worktree 一并移除），以便不再需要的后台会话能被及时清理、不占用资源。

**为什么是这个优先级**：补全会话生命周期闭环（create → 使用 → destroy）；协议层 `destroy` 已是幂等的纯注册表操作（按信封 sessionId 直接删除，未知会话静默 no-op），无需 attach，命令是薄封装。与桌面端「删除会话」入口共用同一协议方法。

**独立测试**：创建一条会话后运行 `wave daemon destroy <sessionId>`，验证 `wave daemon list` 不再列出该会话；对不存在的 sessionId 运行 destroy，验证命令仍以退出码 0 成功（幂等 no-op）。对建在 worktree 里的会话运行 `destroy --remove-worktree`，验证**会话先被销毁、随后** git worktree 与分支被移除，且输出顺序为 `Destroyed session:` → `Removed worktree:`；让该会话先跑一条 Bash 命令（子进程 cwd 落在 worktree 里）再销毁，验证目录与分支都不残留（Windows 上是这条顺序的正面证据）；模拟目录被占用导致移除失败，验证不打印 `Removed worktree`、stderr 给出残留目录与手动清理命令、分支被保留；对普通会话（非 worktree）运行 `--remove-worktree` 会明确拒绝、不误删仓库。对一条**销毁收尾尚未结束**（abort 推送已发出、agent 销毁仍在进行）的会话，验证阻塞中的 `wait` 以退出码 1 退出、stdout 无快照，绝不假报退出码 0。

**验收场景**：

1. **假设** 目标会话托管于该 daemon，**当** 用户运行 `wave daemon destroy <sessionId>` 时，**则** 命令经协议 `destroy` 销毁该会话（agent destroy + 从注册表移除），输出确认信息并以退出码 0 结束，随后 `list` 不再显示该会话。
2. **假设** 指定的 sessionId 不存在（会话已销毁、daemon 重启后内存清空或从未存在），**当** 用户运行 `wave daemon destroy <sessionId>` 时，**则** 销毁是幂等 no-op（无 attach、不会创建会话），命令仍输出确认信息并以退出码 0 结束。
3. **假设** destroy 命令完成后，**当** 命令退出时，**则** 断开与 daemon 的连接；其余会话不受影响、继续运行。
4. **假设** 用户运行 `wave daemon destroy <sessionId> --remove-worktree` 且会话**创建时**的 `sessionCwd` 位于某个 git worktree 内，**当** 命令执行时，**则** 命令先经 `getSessionInfo` 拿会话**创建时**的工作目录（创建后会话内 `cd` 到别处、或 daemon 重启后从 transcript 元数据头恢复，该值都锚定创建目录而非漂移后的 live `currentWorkdir`），用 git 反查其 worktree 路径（`rev-parse --show-toplevel`）、分支（`branch --show-current`）与主仓根（`git worktree list` 第一项，repoRoot 语义与 `createWorktree` 返回值一致）——**解析与拒绝都发生在销毁之前**——然后**先销毁会话、再调协议 `removeWorktree`（params: path/branch/repoRoot，hookBased 按该仓库是否配置 WorktreeCreate hook 判定，与 createWorktree 的返回一致）移除 worktree 与分支**。顺序不可倒置：会话自己的子进程（Bash 起的 shell、测试进程、`node --watch` 等）以该 worktree 为 cwd，Windows 上会拒绝删除被占用目录，先删目录就会「报告成功、目录与分支都还在」（POSIX 允许摘除进程 cwd 所在目录，因此该缺陷只在 Windows 暴露）；`agent.destroy()` 会终止这些子进程，之后目录才可删。stdout 依次输出 `Destroyed session: <sessionId>` 与 `Removed worktree: <path> (branch: <branch>)`，退出码 0。会话内 `cd` 到主仓根等漂移不影响解析——销毁仍落到会话自己的 worktree，不误拒也不误删主仓。
5. **假设** 会话创建时的 `sessionCwd` 等于主仓根（该会话是普通工作目录、并非链接 worktree），**当** 命令执行时，**则** 命令明确拒绝（报错「Refusing to remove the main working tree」）并以非零退出码退出，不调用 `removeWorktree`、不销毁会话——防止误删整个仓库。
6. **假设** 会话工作目录不在任何 git 仓库内（`rev-parse` 失败），**当** 用户运行 `wave daemon destroy <sessionId> --remove-worktree` 时，**则** 命令报错（「Cannot remove worktree: <路径> is not inside a git repository」）并以非零退出码退出，不调用 `removeWorktree`、不销毁会话。
7. **假设** 有人问协议 `destroy` 自己的形状（远端控制页删除会话走的就是它），**则** 它仍是**按信封 `sessionId` 的幂等纯注册表操作**，并多了两个增量：① **可选参数 `removeWorktree?: boolean`**（默认 `false`）——为 `true` 时由 **daemon 自己**从该会话的 `createdWorkdir` 定位 linked worktree（`.git` 是文件 ⇒ 读取 `gitdir` / `commondir` 反推 worktree 路径、分支与主仓根，`hookBased` 按该仓库是否配置 WorktreeCreate hook 判定，与 `createWorktree` 的返回值同语义），**在 `agent.destroy()` 之后**再删目录与分支（agent 的 cwd 就在工作树里，先删目录会让保存 transcript 报 ENOENT、丢尾消息，也正是「先销毁、再删目录」这个顺序的由来）；**定位不到**（不是 worktree / 推导失败 / 删除失败）时**会话照删、不整体失败**。② **返回值从 `null` 扩成 `{worktreeRemoved: boolean}`**（没删工作树或本来就没有时为 `false`）。两条都向后兼容：**不传参数时行为逐字不变**（`wave daemon destroy` 这条命令就是这么调的，它自己的 `--remove-worktree` 走场景 4 那条客户端路径，同样遵守「先销毁、再删目录」，只是解析与输出在客户端）。协议里接 `path` 的 `removeWorktree` 回执同步多了 `removed: boolean`（= 目录是否真的消失，而非是否发起了删除），供需要如实回报结果的调用方使用。
8. **假设** 页面要问「删这条会话会丢多少改动」，**则** 它读的是一条**会话作用域**的只读方法 `getSessionWorktreeChanges`（按信封 `sessionId` 从该会话的 `createdWorkdir` 推导路径并计数，**不接受调用方给路径**），而不是协议里那条接 `path` 的 `getWorktreeChanges`——后者会把「读这台机器上任意目录的 git 状态」开给远端通道。**依据**：与 `removeWorktree` 不放行同一条原则——远端能指名的只能是**它列出来的会话**，不是任意路径。
9. **假设** 会话已经销毁、但 worktree 目录仍被短时占用（子进程刚被终止、Windows 尚未释放句柄），**当** 移除尝试在短暂重试后仍失败时，**则** 会话照常销毁、`Destroyed session:` 照常输出，`removeWorktree` 如实返回「目录还在」，命令**不得**打印 `Removed worktree`，改为在 stderr 输出目录残留与「已保留 <分支>（让残留 checkout 仍可经 git 到达）」的说明，并给出手动清理命令（`rm -rf <path>` 与其后的 `git -C <repoRoot> branch -D <branch>`）；退出码仍为 0——会话这一主目标已完成，工作树移除按既有设计是 best-effort，残留必须以可读告警而非假成功呈现。

---

### 用户故事：停止与重启 daemon（优先级：P1）

作为在远端主机管理常驻 daemon 的用户，我希望 `wave daemon stop` 优雅关闭 daemon（不是 pkill 强杀——先让各托管会话正常销毁、转录存盘），`wave daemon restart` 先优雅停掉旧 daemon 再以当前 CLI 拉起新 daemon，以便本地 CLI 升级后能让 daemon 运行新代码，或在不留孤儿进程的前提下回收/重启 daemon。

**为什么是这个优先级**：daemon 常驻后不再自退（见「Daemon 命令组与默认 socket」场景 5），回收只能靠外部手段；此前仓库用 pkill 脚本强杀（`daemon:kill`，已被本命令取代），强杀不会触发会话存盘收尾。daemon 常驻场景下 `stop` 单独使用不多，绝大多数是为了重启（CLI 升级后让 daemon 跑新代码、或进程异常后重置）——因此 `restart`（= stop + 拉起）是主命令，`stop` 是其组成部分也独立可用。实现沿用既有按需拉起链路（`startDaemon` + 等 socket 就绪），无需桌面端 SSH 那套 killRemoteDaemon（那是另一机制，覆盖远端 SSH 场景）。

**独立测试**：对运行中的 daemon 运行 `wave daemon stop`，验证托管会话全部销毁（agent destroy 各自存盘）后进程退出、socket 文件被删除，命令以退出码 0 结束且未自动拉起新 daemon；daemon 未运行时运行 `wave daemon stop` 输出「Daemon is not running」并以退出码 0 结束（幂等 no-op、不自动拉起）；对运行中的 daemon 运行 `wave daemon restart`，验证旧进程优雅退出后新 daemon（当前 CLI 版本）在相同 socket 就绪、命令以退出码 0 结束；daemon 未运行时运行 `wave daemon restart`，验证等价于直接拉起新 daemon。

**验收场景**：

1. **假设** daemon 正在运行（可能托管会话），**当** 用户运行 `wave daemon stop`，**则** 命令连接默认 socket 并发送协议 `shutdown` 请求；daemon 先销毁全部托管会话（每个 agent 正常 destroy：保存转录、排空 auto-memory、清理后台任务/子代理），再关闭 socket 监听、删除 socket 文件并退出进程；命令等待 socket 消失后输出「Daemon stopped」并以退出码 0 结束——优雅关闭而非 pkill 强杀，存盘收尾完整。
2. **假设** daemon 未运行（socket 不存在，含被 kill / 机器重启后），**当** 用户运行 `wave daemon stop`，**则** 命令不得自动拉起 daemon：输出「Daemon is not running」并以退出码 0 结束（幂等 no-op，脚本可直接调用）。
3. **假设** 运行中的 daemon 未能在停止超时（默认 10 秒）内退出（如会话 destroy 卡住），**当** 用户运行 `wave daemon stop`，**则** 命令以非零退出码退出并在 stderr 明确报错（`wave daemon stop failed: ...`），不无限等待。
4. **假设** daemon 正在运行，**当** 用户运行 `wave daemon restart`，**则** 命令先按 stop 语义优雅停止旧 daemon（发送 `shutdown` 并等待 socket 消失），随后以当前 CLI 按需拉起新 daemon 并等待其 socket 就绪，输出「Daemon restarted」并以退出码 0 结束——CLI 升级后重启 daemon 的主场景：新进程运行升级后的新代码，磁盘上的历史会话仍可从转录恢复，断线前正在进行的任务终止（与 daemon 退出的既有语义一致，不得出现幽灵「运行中」状态）。
5. **假设** daemon 未运行，**当** 用户运行 `wave daemon restart`，**则** 停止阶段是幂等 no-op，命令等价于按需直接拉起 daemon：等待 socket 就绪后输出「Daemon started」并以退出码 0 结束；拉起的 daemon 在启动超时（默认 10 秒）内未就绪时命令以非零退出码 + stderr 明确报错退出（与其它命令的按需拉起错误语义一致）。
6. **假设** stop/restart 的优雅停止正作用于一个尚有客户端连接（如桌面端/其它 CLI 命令）的 daemon，**当** shutdown 请求到达，**则** daemon 销毁全部会话后退出，不等待其它客户端断开；daemon 可能不回复 shutdown RPC 本身（销毁会话后即退出、连接随之关闭），客户端以「socket 消失」作为停止完成的判定依据，不得依赖 RPC 响应。
7. **假设** restart 之前远程控制是 `online`（或 `connecting`——只有这两态表示用户开过且链路是活的或正在拨；`off` 表示没人开过，`error` 一般是 hostToken 被吊销 / 过期，本功能是**保持状态**而不是**重试修复**，所以不恢复它），**当** 用户运行 `wave daemon restart`，**则** 命令在 **stop 之前**向旧 daemon 采样开关状态（采样连接不得拉起 daemon），新 daemon 就绪后自动经 `remoteControlConnect` 拨回（带上 `~/.wave/remote-control.json` 里存的 name 标签，否则手机端那一行的显示名会掉），并以**一行** `Remote control restored (online)` 确认——**不打印**页面地址与二维码（那是 `wave remote-control on` 的呈现，会污染 restart 的输出）。**假设** restart 之前是 `off`、`error`、或根本没有 daemon 在运行（无从采样），**则** 什么都不做，新 daemon 保持 `off`。**这条恢复只属于 `restart`**：开机、以及其它子命令「连接失败时按需拉起」的路径一律不采样、不自动开启——「上次是开的」这个意图**不落盘**，否则它就变成开机自启了；从那个文件里读出的只有 name 这个显示名，不含任何意图。恢复失败（中继拒绝、或新 daemon 的 `enableRemoteControl` 已关）**不改变退出码**（restart 本身已成功），但必须在 stderr 给出原因与可手动执行的 `wave remote-control on`；若只是中继暂时没有应答、拨号仍在进行（服务自身还在有界退避重试中），告警要说「仍在连接」并指向只读的 `wave remote-control status`，**不得**催用户重拨——重拨会把一条可能正要连上的链路推倒。CLI 只拨**一次**、最多等 4 秒（重试归 daemon 自己的退避窗口），不得让 `restart` 挂几十秒。

---

### 用户故事：桌面端 / IDE 插件里的会话也能跑 daemon 命令（优先级：P1）

作为在桌面端或 IDE 插件里干活的用户，我希望内置的 `wave-daemon` 技能在那些端上也能用——哪怕这台机器从来没装过 CLI——以便把长任务委派给后台会话这件事不依赖我另装一个 `wave`。

**为什么是这个优先级**：内置技能对所有前端无条件注册，桌面端 / VS Code / JetBrains 的会话里模型都会调用它；但那三端把 CLI 打包在安装包里、用自带运行时执行（桌面端 `<resources>/wave-cli`、VS Code `dist/wave-cli`、JetBrains 资源目录，按内容哈希拷到 `~/.wave/cli/<端>/`），客户机的 `PATH` 上**没有** `wave`。于是技能正文里的每一条 `wave daemon …` 都是 `command not found`——不是"远端主机没装"，而是"当前这台机器根本没那个命令"。能力本身早就具备：客户端连接失败时拉起 daemon 走的是重执行自己（`process.execPath` + `process.argv[1]`），所以只要能把"本会话自己的 CLI"告诉模型，命令、socket（`~/.wave/daemon.sock`）与协议全都不用变。

**独立测试**：在桌面端（Electron 运行时）与 VS Code / JetBrains（宿主 node）的会话里各调一次 `/wave-daemon`，按正文末尾覆盖段给的前缀执行 `daemon list`，断言命令成功、连的是默认 socket，且与同机 `wave daemon list`（npm 安装的 CLI）列出的会话一致；再把 `wave` 从 `PATH` 里去掉，断言同一前缀仍然跑通。

**验收场景**：

1. **假设**会话运行在桌面端 / IDE 插件随包分发的 CLI 上，**当**调用 `wave-daemon` 技能时，**则**正文末尾追加一段「本会话自己的 CLI」，给出入口与运行时的绝对路径，并明说它替换正文里所有 `wave daemon …` 示例（正文本身仍完整可见）
2. **假设**按该段给的前缀执行任一子命令（如 `daemon list`），**则**行为与 `wave daemon list` 等价：连默认 socket、输出与退出码同构；daemon 未运行时照样按需拉起，且拉起的是**同一份 bundle**（`process.execPath` + `process.argv[1]`，Electron 运行时补回 `ELECTRON_RUN_AS_NODE=1`）
3. **假设**运行时是 Electron，**当**给出前缀时，**则**必须带上 `ELECTRON_RUN_AS_NODE=1`（POSIX）或 `$env:ELECTRON_RUN_AS_NODE=1`（PowerShell）——不加这一个是按普通应用启动，开出的是第二个窗口而不是 CLI
4. **假设**这台机器上同时装了全局 `wave`（npm）且它在 `PATH` 上，**当**模型选择直接用 `wave` 时，**则**两条路等价（同一个 socket），技能不得要求二者版本一致才可用；"升级后要 `restart`" 的既有约束不变
5. **假设** CLI 是源码直跑（`pnpm run wave`，入口是 `.ts`），**或者**入口是 `PATH` 上的 shim（npm 全局安装时 `process.argv[1]` 就是 bin 软链，没有 `.js` 扩展名），**则**不追加该段——前者照源文件重执行跑不起来，后者 `wave` 本身就是它；此时技能继续用 `wave`，`PATH` 上没有就按原有方式失败并如实报错，不得拼出一条跑不通的命令
6. **假设**技能要预授权自己这些命令，**则** `allowed-tools` 必须覆盖绝对路径形式，且按「目录 + 文件名」钉住入口（`Bash(*/bin/wave-code.js daemon *)` 与它的 Windows 分隔符写法；dev 由 `WAVE_CLI_PATH` 指向的 `dist/bundle/wave.mjs` 同理），否则每一轮都要用户确认；**不得**写成 `Bash(*wave-code.js daemon *)`——前导 `*` 会把「任意解释器 + 任意路径下叫这个名字的文件」一起放开。`Bash(wave daemon *)` 保持不变以兼容 npm 安装
   - 带引号的前缀（`"<runtime>" "<entry>" daemon list`）与带 `ELECTRON_RUN_AS_NODE=1` 的前缀都在规则覆盖内：规则按整串正则匹配，叶子级会拿去掉一层引号的版本再比一次，前导 `VAR=value` 先被剥掉
   - 反斜杠那两条只在「Windows 上由 bash 类 shell 驱动」时才有机会命中：PowerShell 会话里工具名是 `PowerShell`，`Bash(…)` 规则一条都不匹配。**PowerShell 会话里这些命令仍会走确认**（`dontAsk` 下自动拒），与 `Bash(wave daemon *)` 在这些会话上一直以来的处境相同——这是权限层的现状，不是本能力的承诺

---

### 边界情况

- **名字是既有标题，不是新存储**：会话名字就是转录里的 `custom-title` 条目（`customTitle`）——桌面端、IDE 插件、会话选择器与本命令组看到的是同一个标签。因此本能力不新增名字表、不新增持久化文件、不新增协议方法：`create --name` / `rename` 都走既有的 `renameSession` 协议（托管中的会话经 agent 内存并随下次存盘写回，非托管的直接追加转录条目），名字在 daemon 重启后仍然有效。
- **解析在客户端，不在协议层**：三层解析（完整 id → 唯一前缀 → 名字）由每个子命令在发请求前完成，命中后**一律按 sessionId 发协议请求**。因此新 CLI 连上**旧 daemon**时名字照样可用（旧 daemon 只认 sessionId，正是客户端解析后发给它的东西），不需要协议升级、也不会出现「daemon 太旧所以名字失效」。
- **前缀匹配的范围是「本 daemon 当前托管的会话」**：`list` 只列托管会话，用户手里的前缀也来自那里；未托管的会话由「完整 id」（永远可用，attach 会把它重新载入）与「名字」覆盖。名字解析在托管会话里没命中时才去查磁盘索引（`listAllSessions`，只取 `main` 且带标题的会话，并排除已托管的 id），因此一次普通寻址不会因为磁盘上历史会话多而变慢或产生歧义。
- **大小写与形状**：名字匹配是精确匹配（不做前缀、不做大小写折叠）——名字是用户自己起的标签，放宽匹配会让「差一个字符」的两个名字互相顶替。id 前缀匹配不区分大小写，但只接受十六进制、至少 4 个字符，避免把一条名字叫 `a` 的会话变得不可寻址。形如完整 UUID 的引用只按 id 解释，不再按名字解释。
- **daemon 未运行 / socket 不存在（按需即用）**：除 `stop` 外，任一子命令连接失败时自动以 nohup 方式拉起 daemon（`wave --daemon ~/.wave/daemon.sock`，nohup+重定向分离会话）并重试连接——daemon 一经拉起即常驻（空闲不退出），仅在被 stop/restart 优雅关闭、kill / 升级重启 / 机器重启后消失，届时下一次子命令连接失败会再次自动拉起；拉起的 daemon 在启动超时（默认 10 秒）内仍未就绪时，命令才以非零退出码 + stderr 明确提示退出，不得挂起或进入 TUI。`stop` 不自动拉起（未运行即幂等成功退出 0）；`restart` 未运行时等价于直接拉起。
- **默认 socket 固定，形态随平台**：所有 `wave daemon` 子命令一律连接默认 socket、不提供 `--socket` 覆盖参数；POSIX 是文件形态的 `~/.wave/daemon.sock`，Windows 是命名管道 `\\.\pipe\wave-daemon-<家目录路径派生的摘要>`（管道名是机器全局命名空间，必须带用户唯一成分，且不能直接拼路径——`\` 与 `:` 在管道名中非法）。服务端与客户端共用同一个映射函数。不面向本地转发的 socket；手工 `wave --daemon <path>` 仍按调用方给的名字启动，不做映射。
- **daemon 宿主平台**：POSIX（Linux / macOS）与 Windows **本机**都支持跑 daemon（内置 wave-daemon 技能把任务委派给本机 daemon 是受支持的用法，两个平台一致）。桌面端的 **SSH 远端主机仍限 POSIX**：OpenSSH 无法把 `-L` 转发指向 Windows 命名管道，且远端的启动/探活/重启依赖 `nohup`、`test -S`、`pkill -f` 与登录 shell（`bash/zsh -lic`）——因此 Windows 只能作为**客户端**连 POSIX 远端主机（这条已支持：本地转发端用 127.0.0.1 TCP 端口），不能作为远端主机被连（见 desktop-remote.md）。
- **按需拉起的诊断性**：拉起 daemon 时子进程的 stderr 落到 `~/.wave/logs/daemon.log`（追加、拉起前超阈值轮换一代），不用管道常连（常驻 daemon 比客户端活得久，父进程退出后写 stderr 会 EPIPE）。子进程在启动窗口内非零退出时，给 1-2 秒撮合窗口（覆盖并发拉起的胜者尚未就绪）后立即失败，不等满启动超时；失败文案含 socket 名字、子进程退出码与 stderr 最后一行，不得只报首连错误码。日志目录不可写时降级为既有文案、不因此失败。
- **`wave daemon` 与 `wave --daemon` 语义冲突**：前者是客户端子命令组（create/list/status/wait/send/respond/abort/destroy/rename/stop/restart），后者是服务端启动标志（也是客户端连接失败时自动拉起的后台进程）；帮助文本须写明差异，避免误用。
- **stop/restart 是优雅关闭，非强杀**：`stop`/`restart` 经协议 `shutdown` 让 daemon 先销毁全部会话（各自存盘收尾）再退出，取代仓库旧的 `daemon:kill` pkill 脚本；停止完成的判定是「socket 消失」而非 shutdown RPC 响应（daemon 销毁会话后即退出，可能来不及应答）。桌面端 SSH 远端 daemon 的升级重启走另一既有机制（ensureRemoteDaemon / killRemoteDaemon，见 desktop-distribution.md「内置 CLI 一致保障」），不受本命令影响；**桌面端远端的 daemon 用专用 socket**（`~/.wave/daemon-desktop.sock`），与本命令组的默认 socket 互不可见、互不从属：`wave daemon stop` / `restart` 不会碰它，它也永远不会被任一子命令按需拉起（见 desktop-remote.md「远端 daemon 与 CLI 默认 socket 隔离」）。
- **重启保持远程控制状态，但不构成开机自启**：远程控制开着这件事只活在 daemon 进程里（`RemoteControlService` 在 `--daemon` 启动时按 `enableRemoteControl` 建出、拨号是 `remoteControlConnect` 的动作），所以换进程就丢——`restart` 因此在 stop **之前**采样、在新 daemon 就绪后**只由这一条命令**拨回。三个边界必须守住：① **不落盘**任何「上次是开的」标记（`~/.wave/remote-control.json` 只存机器身份；restart 只从里面读 name 这个显示名，读它不会让任何进程启动时拨号），因为意图标记会让「进程启动」也能读到它，等于把用户亲手删掉的开机自启绕回来；② 采样与恢复都不在其它路径上（开机、按需拉起、`stop`），`off`、`error` 与「根本没有 daemon」三种情形一律什么都不做；③ 只恢复 `online` / `connecting`——`error`（多是凭证被吊销 / 过期）属于「坏了」，替用户重拨是修复动作，不是保持状态。恢复失败的告警与退出码口径见「停止与重启 daemon」场景 7。
- **list 仅反映当前进程内存态**：`list` 展示的是当前 daemon 进程内 live 的会话（`initialize`/`restoreSession` 载入且仍存活），不扫磁盘索引；daemon 重启（被 kill / 升级重启 / 机器重启）后内存清空、列表为空是正常现象。磁盘上的历史会话（含普通 `wave` TUI 创建的）不在列表中，但知道 sessionId 仍可经 `status`/`send` attach（`restoreSession` 重新载入），无需依赖 `list` 找回。
- **create 新建 vs attach 恢复**：`initialize` 不带 `restoreSessionId` 时总是新建会话（无 attach 分支，无需存在性检查）；`create` 打印的 sessionId 是后续 `status` / `send` / `respond` / `abort` / `destroy` 的寻址依据。`--permission-mode` 非法值校验先于连接——不会因参数错误拉起 daemon。
- **destroy 是幂等注册表操作**：协议 `destroy` 按信封 sessionId 直接删除注册表项（未知会话静默 no-op），无 attach、不创建会话；与 `abort` 不同，destroy 不检查会话是否存活、也不关心是否生成中，只负责销毁。摘除注册表条目发生在 `await` agent 销毁**之前**（顺序固定为「先摘条目、再做耗时收尾：转录存盘、子代理/MCP 清理、auto-memory 排空」）：销毁内部的 abort 推送因此只在条目已摘除之后才发出，销毁窗口内该会话对所有客户端一律按「已不存在」处理——被那次推送唤醒的 `wait` 会走「会话已不存在」（退出码 1）而不是把一条正在消失的会话判成空闲。销毁抛错时条目同样已被摘除（错误照常回给调用方），不会留下半销毁条目。
- **create --worktree 的 workdir 语义**：worktree 路径是链接 worktree 的顶层（`git rev-parse --show-toplevel` 从该目录的返回），而非主仓根；`--worktree` 与 `--workdir` 同时给出时以 `--worktree` 为准（workdir 仅作为 createWorktree 的源仓库起点）。name 缺省（裸 `--worktree`）时由服务端自动生成随机名。
- **重托管以会话记录的工作目录为准**：`initialize` 的 `workdir` 是**客户端**的目录，不是会话的目录——新建会话时二者同一，但 daemon 重启后由 `status`/`wait`/`send`/`respond`/`abort` 发起的重托管带的是「本次客户端恰好在哪个 cwd」。因此 `initialize {restoreSessionId}` 在创建 agent 之前先读转录首行 `{"type":"metadata","workdir":…}`（创建时写一次、此后只追加不重写：会话内 `cd`、EnterWorktree、换 cwd 重托管都改不动它），以它作为 agent 的工作目录——`Agent.create` 的 workdir、`messageManager` 的转录路径、Bash 工具的 cwd 由此一起锚定创建目录，`getSessionInfo` 报出的 `sessionCwd` 也自然正确。这条同时修掉两个静默错位：worktree 会话重启后跑在宿主仓库里（隔离失效、改动写错位置），以及 `destroy --remove-worktree` 因为解析到客户端 cwd 而拒绝/失败、把 worktree 与 `worktree-<name>` 分支留在盘上。记录目录已被手工删除时退回客户端 cwd 并记一条 warn（不崩、但降级可观测）。CLI 自己的 `wave --restore <sessionId>` 走进程内 Agent，不经这条协议路径，语义不变。
- **destroy --remove-worktree 的守卫**：repoRoot 语义与 `createWorktree` 返回值一致（主仓根，`git worktree list --porcelain` 第一项），worktree 路径用 `rev-parse --show-toplevel`（从链接 worktree 返回其自身路径）；两者相等即普通工作目录而非链接 worktree——拒绝移除主工作树，防止 removeWorktree 的 fs.rmSync 回退删掉整个仓库。解析的锚点是会话**创建时**的工作目录（`getSessionInfo` 返回记录值而非会话内 `cd` 漂移后的 live 值；daemon 重启（被 kill / 升级重启 / 机器重启）后经 transcript 元数据头恢复会话时同样锚定创建目录），所以会话中途 `cd` 到主仓根等位置不会导致 worktree 被误判为主工作树而拒绝、也不会把解析导向错误目录。hookBased 按该仓库是否配置 WorktreeCreate hook 判定（与 createWorktree 的返回一致），hook 管理的工作树交给 WorktreeRemove hook 清理、wave 不跑 `git worktree remove`。git 反查失败（非 git 仓库）时报错退出，不销毁会话。
- **销毁先于删目录、结果如实回报**：`--remove-worktree` 的解析与两个拒绝（非 git 仓库、主工作树）都在销毁之前完成（拒绝即整体失败、会话不动），但真正的删除动作排在 `destroy` 之后。原因有两层：会话的子进程以 worktree 为 cwd，Windows 不允许删除被占用目录（先删会得到「假成功」，见 issue #2763），而 `agent.destroy()` 正负责终止它们；同时 agent 的 cwd 就在工作树里，先删目录会让销毁时的 transcript 存盘 ENOENT、丢尾消息（桌面端 `handleDeleteSession` 与协议 `destroy {removeWorktree}` 早就是这个顺序，本命令对齐）。`removeWorktree` 的返回值是「目录是否真的消失」而非「是否发起了删除」，CLI 据此输出：消失 ⇒ `Removed worktree: <path> (branch: <branch>)`；残留 ⇒ 不打印该行，改在 stderr 说明残留位置、被保留的分支与手动清理命令，退出码仍 0（会话这一主目标已完成）。向更早版本的 daemon（回执里没有该字段）请求时退回旧行为，不臆测结果。
- **会话挂起等待审批**：daemon 语义下「等待审批」的会话保持 loading 状态（等同未空闲）；消息中该工具块冻结在 `stage: "running"`（有工具名与参数、无结果字段，结果字段只在 `stage: "end"` 写入），单凭消息无法区分「等审批」与「执行中」，须结合 `listPendingPermissions` 判断；`send` 默认异步派单不进入等待（不存在挂起风险），`--wait <N>` 模式的等待阶段以 N 秒为兜底避免无限挂起，`status` 应如实显示该状态（AskUserQuestion 请求多行完整渲染、其余工具单行摘要，见「查看会话进度与最近消息」场景 4），`wait` 遇到该状态立刻以退出码 3 返回、不继续等（见「阻塞等待会话空闲」故事），`respond` 是处理挂起请求的入口。
- **respond 的决策并非单一 allow/deny**：`PermissionDecision` 含 behavior/message/newPermissionMode/newPermissionRule 四个字段；EnterPlanMode 的 allow 必须附带 `newPermissionMode:"plan"`（按工具智能补全），AskUserQuestion 必须用 `--answer` 提供答案（allow 且 message 为答案 JSON），Bash/Edit 可选 `--rule`/`--mode`；命令须与桌面端行为一致，不得把多选项压成裸 allow/deny。`--answer` 支持两种格式：合法 JSON 对象（key=问题原文、value=选项 label，与桌面端提交的答案对象同构，向后兼容）或逗号分隔的选项序号（第 i 个数字 = 第 i 题的选项序号、从 0 起，与 `status` 渲染序号一致；仅 JSON 解析失败或非对象内容才走序号解析）。
- **requestId 幂等与过期**：服务端对未知 requestId 的 `permissionResponse` 静默忽略；respond 应先行校验（如经 `listPendingPermissions`）并在 requestId 已处理时明确提示，避免用户误以为审批已生效。
- **`send` 默认异步派单、`--wait` 模式输出纯净**：不带 `--wait` 时命令注入消息后立即退出码 0，stdout 仅输出派单确认（`Sent message to session: <sessionId>`），不输出助手回复文本；`--wait <N>` 模式输出助手最终回复文本，流式通知与子代理内部信息不得泄漏到 stdout（与打印模式一致），诊断信息走 stderr。
- **`abort` 中断是幂等操作**：在空闲会话上是无害 no-op，命令仍成功返回；对正在生成（含子代理、bash 命令、slash 命令）或挂起审批的会话，中断后回到空闲（与桌面端中断按钮语义一致）。`abort` 不清除已完成的对话历史，只打断进行中的生成并清空消息队列；无需先经 `status` 确认是否正在生成。
- **通知是多播、客户端按 sessionId 分路**：daemon 把每条会话级通知广播给**所有**已连接客户端，只在信封上标注 `sessionId`，分路是客户端的职责（一个连接承载多个会话是 desktop 远端 / vscode / JetBrains 的常态，host 侧有 `NotificationRouter` 按 sessionId 丢弃未注册会话的通知）。`status` / `wait` / `send` 的订阅必须先按本次 attach 的 sessionId 过滤再写本地状态（订阅早于 `initialize`/`restoreSession` 以接住重放快照，过滤在 `initialize` 返回后绑定），无 `sessionId` 的全局通知（如 `authUrl`）照常放行；否则别的会话的 `loadingChange` / `userMessageAdded` / `assistantMessageAdded` 会被当成自己的状态。
- **`wait` 的退出码是契约**：`0` = 等到空闲、`3` = 会话挂起等待权限审批（立刻返回、不继续等）、`1` = 错误（daemon 连不上 / sessionId 不存在或等待期间被销毁 / `--timeout` 到点）。stdout 只承载最终快照（与 `status --lines N` 同格式），便于 `msg=$(wave daemon wait <id>)` 直接捕获汇报；进度提示走 stderr。等待由**本会话**的 `loadingChange` 与 `backgroundTasksChange`（后台任务起止时推送）唤醒（订阅早于 attach，订阅先按 sessionId 过滤再写状态），醒来后读注册表拿权威状态判定空闲——判据与 `wave -p`（print mode）一致：`isLoading === false` **且** 无运行中的后台任务/子 agent **且** 无待处理消息，三项同时为假才算空闲（只看 `isLoading` 会把「前台回合已结束、后台任务/子 agent 还在跑」误报成完成；`hasPendingMessages` 一项堵住最后一个后台任务刚翻 `completed`、完成通知尚未被消费的 TOCTOU 窗口）。推送只作唤醒、不作判定，因此别的会话的推送既不能结束等待也不能替 `--from-busy` 满足「忙」。只有**两类事实施信不了推送**、走低频兜底查询（默认 2 秒、不得快于 1 秒）：权限审批（挂起时 `loading` 保持 true，无法从 loading 变化中识别）与会话是否仍在 live 注册表中（销毁只伴随一次 `loadingChange:false`，与「本轮生成结束」同形，既不能当「已完成」也不能当「已消失」）——这是去问没有推送通道的事实，不是「每 N 秒查一次 status」的状态轮询。三者的判定顺序固定为**存在性 → 挂起审批(3) → 空闲(0) → 超时(1)**：销毁期间 destroy 内部的 abort 会清掉该会话的 loading（注册表读数与那条 `loadingChange:false` 都指向「已空闲」），空闲判定必须让位于存在性，否则会为一条正在被销毁的会话假报退出码 0（详见「阻塞等待会话空闲」场景 10）。`status` 保持「取一次快照、立刻返回」的契约不变，`wait` 是脚本轮询用法的正式替代而非 `status --watch`。
- **换键与就地重建都不是销毁**：会话可以在存活期间**换 sessionId**（`clearMessages` 铸出新 id、按另一个 id `initializeFromSession`、`updateConfig` 重建时无法恢复原转录）。daemon 会广播 `sessionIdChange`（信封 = 旧 id，载荷 = 新 id）并把注册表条目一起挪到新 id，因此 `wait` / `send` 这类**长时间 attach** 的命令必须跟着换键重绑（过滤器 + 后续查询/快照都用新 id），否则会把一条活着的会话判成「已不存在」（`wait` 退出码 1 / `send --wait` 假超时）。同理，`updateConfig` 的**就地重建**期间会话不摘注册表：它被标记为 `transitioning` 并对外报 `isLoading: true`，保证任何读者都读不到「条目在 + 未生成」这个会被误判成空闲的组合；读类请求照常（旧 agent 仍是同一份转录），写类请求与「把别处会话 restore 进来」一律以可重试的明确错误拒绝；重建失败则直接从注册表移除（不留半死条目，走「已不存在」语义）。这两个状态的唯一可观察面就是「会话仍在 + 未空闲」，不新增退出码、不改判定顺序。
- **attach 是短暂访问**：`status` / `wait` / `send` / `respond` / `abort` 完成即断开连接，不常驻客户端（`create` 为纯注册表操作、`destroy` 按信封 sessionId 无需 attach，仅 `destroy --remove-worktree` 额外调用 `getSessionInfo` 取工作目录）；daemon 与会话的生命周期不受客户端连接影响（attach/detach 语义；daemon 常驻、空闲不退出，会话持续运行至用户销毁、`stop`/`restart` 优雅关闭，或 daemon 被 kill / 升级重启 / 机器重启）。`wait` 的阻塞发生在客户端，命令退出（含被 `Ctrl-C` 中断）后会话照常在 daemon 中继续生成。
