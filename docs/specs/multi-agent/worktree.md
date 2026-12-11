---
name: "CLI Worktree"
description: "`-w/--worktree`、会话内 `EnterWorktree`/`ExitWorktree` 工具与 worktree hook 支持"
order: 90
---

# 功能规格说明：CLI Worktree 支持

**创建日期**：2026-02-27

## 用户场景与测试 _（必填）_

### 用户故事：使用名称创建 Worktree（优先级：P1）

作为开发者，我希望在专用的 git worktree 中启动 Wave 会话并指定名称，以便在不影响主工作目录的情况下开发功能。

**为什么是这个优先级**：这是该功能的核心功能。

**独立测试**：运行 `wave code -w my-feature`，验证 worktree 在 `.wave/worktrees/my-feature` 创建且 CLI 在该目录中启动。

**验收场景**：

1. **假设**我在一个 git 仓库中，**当**我运行 `wave code --worktree my-feat` 时，**则**一个新的 git worktree 在 `.wave/worktrees/my-feat` 创建。
2. **假设** worktree 已创建，**当** Wave CLI 启动时，**则**其工作目录设置为新的 worktree 路径。

---

### 用户故事：自动生成 Worktree 名称（优先级：P1）

作为开发者，我希望快速启动 worktree 会话而不用想名称，以便立即开始工作。

**为什么是这个优先级**：对易用性至关重要，符合请求的行为。

**独立测试**：运行 `wave code -w`，验证 worktree 使用生成的名称（例如 `gentle-swift-breeze`）在 `.wave/worktrees/<generated-name>` 创建。

**验收场景**：

1. **假设**我在一个 git 仓库中，**当**我运行 `wave code -w` 时，**则**系统生成类似 `merry-crafting-sutherland` 的名称。
2. **假设**名称已生成，**当** worktree 被创建时，**则**它使用生成的名称。

---

### 用户故事：带未提交更改退出（优先级：P1）

作为开发者，我希望在退出 worktree 会话时如果有未提交的更改收到警告，这样我就不会意外丢失工作。

**为什么是这个优先级**：防止数据丢失，对用户信任至关重要。

**独立测试**：启动 worktree 会话，创建新文件，退出 CLI，验证"Exiting worktree session"提示出现并带有"uncommitted file"消息。

**验收场景**：

1. **假设**我在 worktree 会话中有 1 个未提交文件，**当**我退出 CLI 时，**则**我看到提示："You have 1 uncommitted file. These will be lost if you remove the worktree."
2. **假设**退出提示已显示，**当**我选择"Keep worktree"时，**则** worktree 保留在其位置且 CLI 退出。
3. **假设**退出提示已显示，**当**我选择"Remove worktree"时，**则** worktree 被删除且 CLI 退出。

---

### 用户故事：带新提交退出（优先级：P2）

作为开发者，我希望在退出 worktree 会话时如果有新提交收到警告，这样我就知道如果移除 worktree 分支将被删除。

**为什么是这个优先级**：对管理 git 历史和分支很重要。

**独立测试**：启动 worktree 会话，进行提交，退出 CLI，验证提示提及提交和分支删除。

**验收场景**：

1. **假设**我在 worktree 会话中提交了 1 次（相对**进入该工作树时**的 HEAD），**当**我退出 CLI 时，**则**我看到提示："You have 1 commit on worktree-`<name>`. The branch will be deleted if you remove the worktree."
2. **假设**退出提示已显示，**当**我选择"Remove worktree"时，**则** worktree 及其关联分支被删除。
3. **假设**本次会话既没有提交也没有未提交改动，只是这条分支相对仓库默认分支本来就有提交（工作树从 feature 分支拉出、或它的提交早已被 squash 合并进默认分支），**当**我退出 CLI 时，**则**不得提示「有新提交」——判据是「进入该工作树后 HEAD 前进了几个提交」，不是「这条分支比默认分支多几个提交」。

---

### 用户故事：干净退出（优先级：P2）

作为开发者，我希望如果我没有做任何更改，CLI 自动清理 worktree，这样我就不必手动删除空的 worktree。

**为什么是这个优先级**：通过为"只读"或"无更改"会话自动清理来改善用户体验。

**独立测试**：启动 worktree 会话，不做任何更改，退出 CLI，验证它立即退出且 worktree 目录和分支被删除。

**验收场景**：

1. **假设**我在 worktree 会话中没有未提交的更改和新提交，**当**我退出 CLI 时，**则**它立即退出，且 git worktree 及其关联分支被删除。

---

### 用户故事：删除 worktree 只删除自己的临时分支（优先级：P1）

作为开发者，我希望删除 worktree 时保留我在该 worktree 内 checkout 的其它分支，以便我不会因为结束一个会话而丢掉一条尚未合并的功能分支。

**为什么是这个优先级**：删除 worktree 时会执行 `git branch -D`，未合并的提交只剩不可达的 dangling 对象，普通用户找不回来（`git branch -d` 的合并检查不参与）；而在 worktree 里另开一条功能分支是常见工作流，结束会话与删掉那条分支并无必然关系。Claude Code 只删除 worktree 自己的临时分支。

**独立测试**：在 worktree 会话内 `git checkout -b feat-x` 并提交，然后删除该 worktree（CLI 退出对话框 / ExitWorktree 工具 / stdio RPC 删除会话各验一次），验证 `feat-x` 仍存在、其提交仍可通过分支名访问，临时分支 `worktree-<name>` 被删除。

**验收场景**：

1. **假设**我在 worktree 会话内 checkout 了另一条分支并留有提交，**当**从任意入口删除该 worktree，**则**该分支必须保留，其提交仍可通过分支名访问。
2. **假设** worktree 当时 checkout 的分支与其临时分支 `worktree-<name>` 不同，**当**删除该 worktree，**则**只删除 `worktree-<name>`，不得删除 checkout 的那条分支。
3. **假设** worktree 目录删除失败（长路径、文件被占用等）而目录残留，**当**删除流程结束，**则**临时分支与 checkout 分支都保留（既有「目录没删掉就不删分支」语义不变）。

---

### 用户故事：删除失败不留 git 登记（优先级：P1）

作为开发者，我希望删除 worktree 失败时不要给仓库留下一条指向空目录的 git 登记，以便 `git worktree list` 不随失败次数累积、`git branch -D` 也不因为这条登记而拒绝删除。

**为什么是这个优先级**：删除失败一次就多一条登记，而登记指向的目录已经不是一个 checkout——没有会话再触发清理，用户只能手工 `git worktree prune`（本机就是这么攒到 26 个的）。Claude Code 的做法是在"删除已经开始且内容已经动过"时撤销登记（`deregisterIfStopped` 语义），而不是把 `.git` 指针写回去。

**独立测试**：在 Windows 上让内容删除中途失败（占用其中的文件），删除结束后 `git worktree list` 不再列出该 worktree、`git -C <repoRoot> branch -D worktree-<name>` 能成功、目录残留里的未提交文件仍在且内容不变；再让内容阶段一个条目都没删掉就失败，验证登记保留（`.git` 指针仍在，`git worktree list` 仍列出）。

**验收场景**：

1. **假设** 内容删除阶段已经删掉过至少一个条目后失败（目录已不是 checkout），**当** 删除流程结束，**则** 撤销 git 对该 worktree 的登记——`git worktree list` 不再列出它、`branch -D` 因登记而产生的拒绝消失；目录残留与其中的文件原样保留（撤销登记不等于清空目录），其后一次 `git worktree prune` 清掉登记目录。
2. **假设** 内容删除阶段一个条目都没删掉（目录仍是完整 checkout），**当** 删除失败，**则** 保留登记，不写回也不删除 `.git`——目录仍可被 git 当作该 worktree 使用。
3. **假设** 登记无法确证属于该 worktree（`<commonGitDir>/worktrees/<entry>/gitdir` 的反指针不指回它的 `.git`、被 `git worktree lock` 锁定、或其目录下出现 `objects` / `config` / `packed-refs` / `hooks` / `worktrees` 这类 git 目录自有文件、或这些检查无法完成），**当** 删除失败，**则** 保留登记并在结果里写明保留原因，不做撤销。
4. **假设** 登记已被撤销，**当** 删除流程结束，**则** 临时分支与 checkout 分支都保留——已提交的工作仍可按分支名找回，未提交的改动只在残留目录里。

---

### 用户故事：Worktree 删除进度提示（优先级：P2）

作为在 Windows 上使用 Wave 的开发者，我希望删除 worktree 时能看到"正在删除"和"完成"的进度提示，以便我了解 CLI 正在执行删除而不是卡死。

**为什么是这个优先级**：Windows 上递归删除 worktree 目录（尤其含 node_modules 等深路径时，git 删除失败后的 fs.rmSync 兜底）可能耗时数十秒。CLI 退出对话框选择 "Remove worktree" 后 Ink 界面已卸载，删除是同步阻塞的，完成前终端无任何输出，用户会误以为 CLI 挂死。放弃 Windows 删除速度优化，改为提供明确的进度反馈（`WorktreeRemove` hook 接管删除同理可能耗时）。

**独立测试**：在 Windows 上进入含深路径依赖的 worktree 会话，Ctrl+C 退出并选择 "Remove worktree"，验证终端先显示 "Deleting worktree ..."、删除完成后显示 "Done." 并退出；再运行 `wave -p` 打印模式，clean worktree 退出时验证同样显示两种提示；让删除失败（目录被占用 / 移除被拒），验证不再打印 "Done."，而是打印目录残留位置、被保留的分支与手动清理命令。

**验收场景**：

1. **假设** CLI 退出对话框选择 "Remove worktree"，**当** 删除执行前，**则** 终端显示删除进度提示（如 `Deleting worktree ...`），且提示持续显示直到删除结束。
2. **假设** 删除成功完成（目录确实消失），**当** 删除结束时，**则** 终端显示完成提示（如 `Done.`），随后进程退出。
3. **假设** 删除失败（git 与 fs.rmSync 兜底均失败，或移除路径被拒），**当** 删除结束时，**则** 显示目录残留位置、被保留的分支（`worktree-<name>` 不删——残留目录里可能还有未提交的工作，分支保留才能按名字找回）与手动清理命令（`rm -rf <path>`，必要时再加 `git -C <repoRoot> branch -D <branch>`），**不得**打印完成提示；进程照常退出（删除为 best-effort，不阻塞退出，退出码仍按本次会话运行结果）。`wave daemon destroy --remove-worktree` 采用同一判定与同一套文案。
4. **假设** 由 `WorktreeRemove` hook 接管删除（hook 脚本可能耗时），**当** CLI 退出对话框选择 "Remove worktree" 时，**则** 同样显示删除进度提示与完成提示；hook 未真正删掉目录时（无 hook 配置 / hook 未删除）按场景 3 处理——结论只认文件系统，不认「hook 跑了」。
5. **假设** print 模式（`wave -p`）下 clean worktree 自动删除，**当** 删除执行时，**则** 同样显示删除进度提示，并按场景 2 / 3 区分完成与残留。
6. **假设** 退出对话框选择 "Keep worktree"，**当** 退出时，**则** 不显示任何删除提示（worktree 未被删除）。
7. **假设** 会话中 AI 调用 ExitWorktree 工具（`action: "remove"`），**当** 删除执行时，**则** 行为不变——工具结果文本本身就是反馈，不引入终端进度提示。
8. **假设** 会话刚跑过一条 Bash 命令（其 shell / 子进程以该 worktree 为 cwd）就立刻删除 worktree，**当** 目录首次删除因句柄未释放而失败时，**则** 短重试（毫秒级、共 2 次重试）后可删除即按场景 2 报告；只有重试后仍失败才按场景 3 报告——Windows 上句柄释放晚于进程退出，不能因此把一次可恢复的失败当残留。

---

### 用户故事：会话中 EnterWorktree 工具（优先级：P1）

作为使用 Wave 的开发者，我希望在会话中通过向 AI 请求来创建 worktree，以便在不重启会话的情况下隔离我的工作。

**为什么是这个优先级**：匹配 Claude Code 的 EnterWorktree 工具行为并支持 AI 驱动的工作流。

**独立测试**：在任何目录中启动 Wave 会话，要求 AI"create a worktree"，验证 worktree 被创建、会话的工作目录切换到新的 worktree，且主仓库中的 `.wave/settings.local.json` 与 `.worktreeinclude` 列出的文件被复制到新 worktree。

**验收场景**：

1. **假设**我在一个 git 仓库中，**当**我要求 AI"create a worktree"时，**则** AI 调用 `EnterWorktree` 工具并创建新的 git worktree。
2. **假设** EnterWorktree 被调用，**当**工具执行时，**则**会话的工作目录切换到新的 worktree 路径。
3. **假设**我要求 AI 创建带有特定名称的 worktree，**当** AI 使用 `name` 调用 EnterWorktree 时，**则** worktree 使用该名称。
4. **假设**未提供名称，**当** EnterWorktree 被调用时，**则**生成随机名称（例如 `swift-fox-123`）。
5. **假设**我已经在 worktree 会话中，**当** AI 调用 EnterWorktree 时，**则**工具失败并显示错误，指示我已在 worktree 会话中。
6. **假设**我不在 git 仓库中且未配置 `WorktreeCreate` hook，**当** AI 调用 EnterWorktree 时，**则**工具失败并显示错误，指示没有可用的 git 仓库。
7. **假设**主仓库存在 `.wave/settings.local.json`，**当** EnterWorktree 创建新 worktree 时，**则** `.wave/settings.local.json` 被复制到新 worktree（与 CLI `-w` 路径行为一致）。
8. **假设**主仓库存在 `.worktreeinclude` 文件且列出了被 gitignore 的项目文件（如 `.env`、`.mcp.json`），**当** EnterWorktree 创建新 worktree 时，**则**这些文件被复制到新 worktree。
9. **假设**复用了已存在的 worktree 目录，**当** EnterWorktree 执行时，**则**不执行上述文件复制（避免覆盖既有 worktree 中的本地状态）。

---

### 用户故事：会话中 ExitWorktree 工具（优先级：P1）

作为使用 Wave 的开发者，我希望在会话中通过向 AI 请求来退出 worktree，以便在不结束会话的情况下返回原始工作目录。

**为什么是这个优先级**：匹配 Claude Code 的 ExitWorktree 工具行为并支持 AI 驱动的工作流。

**独立测试**：通过 EnterWorktree 启动 worktree 会话，要求 AI"exit the worktree"并使用 `action: "keep"`，验证会话返回原始目录且 worktree 被保留。

**验收场景**：

1. **假设**我在 EnterWorktree 创建的 worktree 会话中，**当**我要求 AI"exit the worktree"并使用 `action: "keep"` 时，**则**会话返回原始目录且 worktree 被保留。
2. **假设**我在 worktree 会话中，**当**我要求 AI"exit the worktree"并使用 `action: "remove"` 时，**则**会话返回原始目录且 worktree 被删除。
3. **假设**我在 worktree 会话中有未提交的更改，**当** AI 使用 `action: "remove"` 且无 `discard_changes` 调用 ExitWorktree 时，**则**工具拒绝并列出未提交的文件和提交。
4. **假设**我在 worktree 会话中有未提交的更改，**当**用户确认丢弃时，**则** AI 使用 `discard_changes: true` 重新调用并移除 worktree。
5. **假设**没有活跃的 EnterWorktree 会话，**当** AI 调用 ExitWorktree 时，**则**工具返回无操作消息而不进行任何文件系统更改。

---

### 用户故事：Worktree 工具失败时一行说清（优先级：P2）

作为使用 worktree 的开发者，当 `EnterWorktree` / `ExitWorktree` 失败时，我希望那两个块折叠着的那一行就把「hook 到底报了什么错」「我下一步该带什么参数重试」讲清楚，而不必展开才能知道，也不必读两句重复的话。

**为什么是这个优先级**：失败态的折叠行由 `error` 单独承担（CLI `ToolDisplay` 与 webview 工具块都无条件渲染 `error`，且在给定 `error` 时不再显示 `shortResult` / `result`），而 `content` 里的完整诊断只在展开后可见。`WorktreeCreate` hook 失败时，用户与 AI 都只看到一句 `WorktreeCreate hook failed`，hook 脚本自己的报错被埋掉；`ExitWorktree` 因无法验证状态而拒绝时也只有一句状态标签，看不到 `discard_changes: true` 这个逃生门。它只改失败文案、不改任何执行语义，故为 P2。

**独立测试**：构造 hook 失败（stderr 多行报错 / 无输出）与 `ExitWorktree` 的两种拒绝（无法验证、存在未提交改动），断言返回的 `error` 文案；再在 CLI 与 webview 里渲染该失败块，确认折叠态只有这一行、没有第二条摘要。

**验收场景**：

1. **假设** `WorktreeCreate` hook 全部失败，**当** `EnterWorktree` 返回失败，**则** `error` 取 hook 自身输出里的诊断行 —— 首个形如错误的行（如 `Error: Cannot find module '…'`），没有则取首个非空行；**不带** `WorktreeCreate hook failed` 标签与命令前缀（两者都吃掉这一行的宽度且无新增信息）；单行超长时截断到约 80 字符并保留行首的原因措辞；hook 无任何输出时回退为 `WorktreeCreate hook failed`。
2. **假设** `ExitWorktree` 因无法验证 worktree 状态而拒绝，**当** 返回失败，**则** `error` 指出下一步可执行的动作（`Could not verify worktree state — retry with discard_changes: true`），而不是只给一句状态标签。
3. **假设** `ExitWorktree` 因存在未提交改动或提交而拒绝，**当** 返回失败，**则** `error` 同时给出「有什么」（未提交文件数 / 提交数）与「下一步」（`discard_changes: true`）；分支名不进这一行（`content` 里保留）。
4. **假设**失败原因本身已足够明确（如 `Already in a worktree session`、`Not in a git repository`、`Invalid worktree name: …`），**当** 返回失败，**则** `error` 保持原样，不额外堆砌建议。
5. **假设**任一宿主渲染上述失败块（CLI 折叠态 / webview 工具块），**当** 渲染，**则**折叠态只有 `error` 这一行，不额外引入 `shortResult` 或第二条摘要 —— 同一件事不打印两遍。

---

### 用户故事：git 未安装时给出可执行的提示（优先级：P1）

作为在一台没装 git（或 PATH 里找不到 git）的机器上使用 Wave 的开发者，我希望 worktree 相关操作失败时看到的是「缺什么、怎么装、装完要不要重启」，而不是 `spawnSync git ENOENT` 这类进程级错误，以便我立刻知道下一步该做什么。

**为什么是这个优先级**：全新机器、公司镜像机、只在 GUI 里用而没装过命令行工具的环境，git 缺失是常见开局；现状是把 spawn 失败原样抛到用户面前（`Failed to create worktree: spawnSync git ENOENT`），用户既读不出「没装 git」，也不知道装完要不要重启。对齐 Claude Code 的做法：不在每个调用点预检 git 是否存在，而是在执行 git 的那一层把「命令根本没起来」归一成一句可读文案。

**独立测试**：把 git 从 PATH 移出（用一个不含 git 的 PATH 启动）后分别走 CLI `wave code -w my-feat`、会话内 `EnterWorktree` 工具、`ExitWorktree` 的删除路径与子代理 worktree 创建，验证四处失败文案是同一句「缺少 git + 该平台的安装办法 + 装完重启应用」，且不含 `ENOENT` / `spawnSync` 字样；把 git 放回 PATH 并重启后同样操作成功。

**验收场景**：

1. **假设**机器上没有 git（或 PATH 里找不到 git），**当**用户运行 `wave code -w my-feat`，**则**失败输出指出缺少 git，并给出该平台的安装办法与「安装后重启应用」，不出现 `ENOENT` / `spawnSync` 这类进程级措辞。
2. **假设**同上，**当**AI 调用 `EnterWorktree` 工具，**则**折叠态那一行（`error`）给出同一句提示，不出现 `ENOENT`。
3. **假设**同上，**当**子代理以 worktree 隔离启动，**则**失败原因同样归一为这句提示——创建侧的入口共用同一层文案，不做逐点特判。删除路径（`ExitWorktree`）不在同一要求内：它先按文件系统删目录，git 只剩 `worktree prune` 与 `branch -D` 两步收尾，失败只记日志、不向用户报错（目录已删掉时用户的结论仍是「删除成功」）。
4. **假设**失败不是「git 起不来」而是 git 正常执行后报错（目录不是仓库、权限不足、路径被占用），**当**操作失败，**则**文案保持 git 自身的报错，不被归一覆盖——归一只针对「命令根本没起来」这一种情形。
5. **假设**用户按提示装好 git 并重启应用，**当**再次执行同一操作，**则**正常创建 worktree；产品不做后台轮询、不自动重试，也不在启动时预检并弹窗。

---

### 用户故事：WorktreeCreate Hook 接管 Worktree 创建（优先级：P2）

作为在非 git 或自定义 VCS 环境中使用 Wave 的开发者，我希望配置 `WorktreeCreate` hook 后由 hook 脚本创建 worktree（wave 不再自行执行 `git worktree add`），以便 worktree 创建与外部资源初始化（如 MySQL schema、Redis 实例、docker compose 项目）在同一脚本中完成。

**为什么是这个优先级**：对齐 Claude Code 的 WorktreeCreate replace 语义（官方文档决策控制为 "Path return"）。codechat 场景需要在 worktree 创建时同步初始化 MySQL schema/Redis，通知型 hook 无法保证资源与 worktree 同生命周期；replace 语义下创建本身由 hook 完成，资源初始化天然内聚。

**独立测试**：settings.json 配置 `WorktreeCreate` hook 为 `bash -c 'mkdir -p "$WAVE_PROJECT_DIR/.wave/worktrees/$(jq -r .name)" && echo "$WAVE_PROJECT_DIR/.wave/worktrees/$(jq -r .name)"'`（脚本自行创建目录并输出路径），运行 `wave code -w my-feat` 与 EnterWorktree 工具，验证 CLI 工作目录切换为 hook 输出的路径、wave 未执行 `git worktree add`；再配置一个输出空 stdout 的 hook，验证创建被阻止并报错 `WorktreeCreate hook failed: ...`。

**验收场景**：

1. **假设** settings.json 配置了 `WorktreeCreate` hook，**当** 通过 CLI `-w <name>` 启动会话时，**则** wave 不执行 `git worktree add`，改为执行 hook，stdin JSON 包含 `hook_event_name: "WorktreeCreate"` 与 `name`（worktree 名）。
2. **假设** 配置了多个 `WorktreeCreate` hook 且至少一个成功（退出码 0 且 stdout 非空），**当** 创建执行时，**则** 第一个成功 hook 的 stdout 去除首尾空白后即 worktree 绝对路径，会话工作目录切换到该路径，会话标记为 hook-based。
3. **假设** 所有 `WorktreeCreate` hook 均失败或 stdout 为空，**当** 创建执行时，**则** 创建被阻止，错误信息形如 `WorktreeCreate hook failed: <command>: <output>`，CLI `-w` 报错退出、EnterWorktree 工具返回失败。
4. **假设** 未配置 `WorktreeCreate` hook，**当** 通过 CLI `-w` 或 EnterWorktree 创建 worktree 时，**则** 行为与现状完全一致（wave 自行 `git worktree add`、复制 `settings.local.json` 与 `.worktreeinclude`、非 git 仓库报错）。
5. **假设** 我不在 git 仓库中但配置了 `WorktreeCreate` hook，**当** 通过 EnterWorktree 工具创建时，**则** 创建成功（不再要求 git 仓库），worktree 路径来自 hook stdout。
6. **假设** hook-based worktree 创建成功，**当** 会话启动或切换时，**则** 跳过 git worktree 的 post-creation setup（`settings.local.json` / `.worktreeinclude` 复制与 git hooks 配置），初始化由 hook 脚本自行负责（对齐 Claude Code）。
7. **假设** hook-based worktree 的路径本身就是 git worktree（hook 脚本内部执行了 `git worktree add`），**当** 会话期间使用 git 相关功能时，**则** 正常工作（路径即真实 git worktree，wave 不会重复创建）。
8. **假设** 会话工作目录已漂到仓库子目录或仓库之外（模型在 shell 里 `cd` 所致），**当** `WorktreeCreate` / `WorktreeRemove` hook 执行时，**则** hook 进程以 git 主仓库根为 cwd 运行（不在 git 仓库内时保持调用方给定的目录，供自定义 VCS 使用），`$WAVE_PROJECT_DIR` 为会话根，因此 hook 命令即使写相对路径也能解析；会话 workdir 已被删除时 hook 在会话根启动而非 spawn 失败。

---

### 用户故事：WorktreeRemove Hook 接管 Hook-based Worktree 删除（优先级：P2）

作为使用 hook-based worktree（由 `WorktreeCreate` hook 创建）的开发者，我希望无论通过哪个入口删除 worktree，都由配置的 `WorktreeRemove` hook 接管删除（wave 不执行 `git worktree remove`），以便 hook 脚本在删除 worktree 的同时清理其创建的外部资源（如 MySQL 数据库 schema、Redis DB、docker compose 项目等）。

**为什么是这个优先级**：对齐 Claude Code 的 WorktreeRemove replace 语义。当前通知型实现下 WorktreeRemove 仅在 dirty 退出对话框选择 "Remove worktree" 时触发，clean 退出直接 `git worktree remove` 导致外部资源残留（如 MySQL schema）；replace 语义下删除本身由 hook 完成，资源清理与删除天然同生命周期，且 clean/dirty 两条退出分支与所有删除入口统一触发。

**独立测试**：settings.json 同时配置 `WorktreeCreate`（输出 `mktemp -d` 路径）与 `WorktreeRemove`（`bash -c 'jq -r ".hook_event_name, .worktree_path" >> /tmp/wave-hook-test.log && rm -rf "$(jq -r .worktree_path)"'`），分别通过 5 个入口删除 hook-based worktree（CLI 退出对话框选 Remove、CLI clean 退出、`wave -p` 打印模式、ExitWorktree 工具 `action: "remove"`、stdio RPC 删除后台会话），验证每个入口都触发 hook、删除由 hook 脚本完成、wave 未执行 `git worktree remove`、日志包含正确字段。

**验收场景**：

1. **假设** hook-based worktree 会话中没有任何更改，**当** 我退出 CLI 时，**则** `WorktreeRemove` hook 被触发（clean 退出同样触发），wave 不执行 `git worktree remove`，删除由 hook 脚本完成。
2. **假设** hook-based worktree 会话中有未提交更改或新提交，**当** 退出对话框选择 "Remove worktree" 时，**则** `WorktreeRemove` hook 被触发，wave 不执行 `git worktree remove`，删除由 hook 脚本完成。
3. **假设** hook-based worktree 会话中，**当** AI 调用 `ExitWorktree` 且 `action: "remove"` 时，**则** hook 被触发；若会话状态无法用 git 校验（hook-based 会话无 originalHeadCommit 基线，或目录本身不是 git 仓库），工具按 fail-closed 语义要求 `discard_changes: true` 才执行移除（对齐 Claude Code，与 git-based worktree 行为一致）。
4. **假设** hook-based worktree 会话中，**当** `wave -p` 打印模式会话结束时，**则** hook 被触发并接管删除。
5. **假设** hook-based worktree 属于 stdio 后台会话，**当** 前端通过 RPC 删除其 worktree 时，**则** hook 被触发并接管删除；RPC 校验跳过 repo-root containment 检查（repoRoot 是兜底值，hook 拥有路径）。
6. **假设** `WorktreeRemove` hook 执行时，**当** stdin JSON 被构造时，**则** 包含 `hook_event_name: "WorktreeRemove"` 与 `worktree_path`（worktree 绝对路径），不含 `name` 字段（名称由 hook 通过 `basename "$worktree_path"` 派生，与 Claude Code 官方输入格式一致）。
7. **假设** `WorktreeRemove` hook 失败（非 0 退出码）或超时，**当** 删除发生时，**则** 错误仅被记录（不显示为阻止性错误、不重试），worktree 目录是否残留由 hook 脚本负责（对齐 Claude Code：仅记录错误日志）。
8. **假设** worktree 创建时配置了 `WorktreeCreate` hook（hook-based）但删除时未配置 `WorktreeRemove` hook，**当** 删除发生时，**则** wave 不执行 `git worktree remove`，仅记录警告 "No WorktreeRemove hook configured, hook-based worktree left at: `<path>`"（对齐 Claude Code）。
9. **假设** worktree 由 wave 通过 git 创建（未配置 `WorktreeCreate` hook），**当** 任何入口删除该 worktree 时，**则** `WorktreeRemove` hook 不触发，wave 照常执行 `git worktree remove --force` 与 `git branch -D`（现有行为不变）。

---

### 用户故事：手动删除 worktree 后会话自动恢复（优先级：P1）

作为开发者，我希望在会话中手动执行 `git worktree remove` 删掉当前 worktree 目录后，会话的工作目录自动回退到主仓库，以便会话内需要 spawn 子进程的工具（Bash、Grep、后台任务）不会因 cwd 失效而全部 ENOENT 崩溃。

**为什么是这个优先级**：手动 `git worktree remove` 绕过 wave 的退出流程（ExitWorktree 工具 / CLI 退出对话框 / stdio RPC），会话的 "Workdir" 仍指向已删除目录。Node `spawn()` 会先 chdir 到 `cwd`，cwd 不存在直接抛 ENOENT——Bash（`spawn /bin/bash ENOENT`）、Grep（`spawn rg ENOENT`）、后台任务全部失效，而 Read/Write/Glob 正常，会话直接残废。Claude Code 的处理是在 spawn 前对 cwd 做 `realpath()` 检查并回退到 originalCwd，但其 originalCwd 在 worktree 会话中期就是 worktree 路径本身，回退同样失败，只能给出"目录不存在，请重启"的干净报错；wave 的 `getOriginalWorkdir()` 稳定指向主仓库（进入 worktree 时不改写），可以真正自动回退，比 Claude Code 更彻底。

**独立测试**：进入 EnterWorktree 会话，在会话内用 Bash 执行 `git worktree remove --force <name>` 删除当前 worktree 目录，再执行任意 Bash/Grep 命令，验证命令正常执行、工作目录已回退到主仓库、工具结果包含回退提示；再调用 ExitWorktree，验证返回无操作消息（不报错）。

**验收场景**：

1. **假设** 会话在 EnterWorktree 创建的 worktree 中，**当** 用户在会话内手动执行 `git worktree remove --force` 删除当前 worktree 目录，**则** 下一次工具调用构建上下文时检测到会话 cwd 失效，自动回退到主仓库（原始 cwd），不再指向已删除目录。
2. **假设** 回退已发生，**当** 会话内继续执行 Bash / Grep / 后台任务等需要 spawn 子进程的工具时，**则** 工具正常执行，不再出现 `spawn /bin/bash ENOENT` 或 `spawn rg ENOENT`。
3. **假设** 回退已发生，**当** 下一个 spawn 工具执行时，**则** 工具结果开头包含提示："Note: working directory `<已删除路径>` no longer exists; session working directory recovered to `<主仓库路径>`"（该提示仅出现一次）。
4. **假设** 回退已发生，**当** AI 调用 ExitWorktree 工具时，**则** 返回无操作消息（会话的 worktree 状态已随回退清除），不进行任何文件系统更改、不报错。
5. **假设** 回退已发生，**当** AI 调用 EnterWorktree 工具时，**则** 能正常创建新的 worktree 会话（旧会话状态已清除，不会被误拒为"已在 worktree 会话中"）。
6. **假设** 会话原始工作目录（主仓库）本身也不存在（极端场景），**当** 检测到当前 cwd 失效时，**则** 不进行回退，保持原值（没有有效的回退目标）。
7. **假设** 原始工作目录是有效的主仓库，**当** 检测到当前 cwd 失效并回退时，**则** 日志记录 warn 级 "Working directory ... no longer exists; recovered session workdir to ..."，且宿主（CLI/webview）通过 workdirChange 通知更新会话工作目录显示。
8. **假设** 用户在会话内手动删除 worktree 目录，**当** 删除发生时，**则** WorktreeRemove hook 不补触发——hook 契约要求目录仍存在（git 移除**之前**）以便 hook 读取目录内文件定位外部资源，且触发时机落在任意下一次工具调用对用户是意外副作用；与 Claude Code 行为一致（CC 也不检测手动删除、不补触发 hook）。用户通过工具提示获知目录已失效并完成回退。

---

### 用户故事：stdio 多 Agent 并发下的 Worktree 会话隔离（优先级：P1）

作为通过 stdio 后端同时运行多个会话的用户（例如 VS Code 侧边栏 + 多个编辑器标签页 / 多个窗口，或 JetBrains 插件），我希望一个会话进入 worktree 不会影响其它并发会话的工作目录、worktree 状态或工具执行，以便每个会话彼此隔离、互不干扰。

**为什么是这个优先级**：stdio 后端为多个前端会话（各自持有独立的 Agent）多路复用同一个进程。当前 worktree 状态使用进程级全局状态（`process.chdir()` 与模块级单例），会导致跨会话污染甚至数据破坏（一个会话可能误删另一个会话的 worktree 分支），破坏多租户隔离这一核心约束。

**独立测试**：在同一个 stdio 进程内启动两个会话 A 和 B。让 A 调用 `EnterWorktree`，验证 B 的工作目录、`EnterWorktree` 可用性、以及 B 的工具（bash/read/write/glob/grep）解析相对路径的基准目录均不受影响；再让 B 也调用 `EnterWorktree`，验证 B 能独立进入自己的 worktree（不被 A 的状态误拒）；最后让 B 调用 `ExitWorktree`，验证它只操作 B 自己的 worktree，绝不影响 A 的目录或分支。

**验收场景**：

1. **假设** stdio 进程内有并发会话 A 和 B，**当** A 调用 `EnterWorktree` 时，**则** B 的工作目录保持不变，B 的工具仍以 B 自己的工作目录为基准解析路径。
2. **假设** A 已进入 worktree 会话，**当** B 调用 `EnterWorktree` 时，**则** B 能成功进入自己的 worktree，不会因 A 的 worktree 会话状态而被误拒。
3. **假设** A 和 B 各自处于自己的 worktree 会话中，**当** B 调用 `ExitWorktree` 时，**则**只有 B 的工作目录被恢复、只有 B 的 worktree 被处理（keep/remove），A 的工作目录、worktree 目录和分支完全不受影响。
4. **假设** 只有 A 处于 worktree 会话中，**当** B（从未进入 worktree）调用 `ExitWorktree` 时，**则** B 得到无操作结果，A 的 worktree 会话状态不受影响。

---

### 用户故事：基于本地 HEAD 创建 Worktree（优先级：P2）

作为在本地分支上工作的开发者，我希望新 worktree 可基于当前本地 HEAD（而非 origin 默认分支）创建，以便基于尚未推送的本地分支工作、并避免联网 fetch。

**为什么是这个优先级**：对齐 Claude Code 2.1.203 的 `worktree.baseRef` 设置。默认 `fresh` 保持现有行为，`head` 覆盖"基于本地分支"诉求。

**独立测试**：临时仓库 `git checkout` 到某本地分支，settings.json 设置 `worktree.baseRef: "head"`，运行 `wave code -w` 或要求 AI 调用 `EnterWorktree`，验证新 worktree 的 HEAD 等于该本地分支的提交，且全程未发起网络请求；再改回 `"fresh"` 验证走 origin 默认分支。

**验收场景**：

1. **假设** settings.json 设置 `worktree.baseRef: "head"`，**当**通过 CLI `-w` 或 `EnterWorktree` 创建新 worktree 时，**则**新分支基于当前本地 HEAD 创建，不解析 `origin/<默认分支>` 也不发起 fetch。
2. **假设** `worktree.baseRef` 未设置或为 `"fresh"`，**当**创建新 worktree 时，**则**沿用现有 `fresh` 行为（基于 `origin/<默认分支>`，fetch→HEAD 兜底），与既有 fresh 行为一致。

---

### 用户故事：bypassPermissions 模式下 Worktree 安全拦截仍生效（优先级：P1）

作为开发者，我希望即使开启了"跳过权限确认"（bypassPermissions）模式，worktree 会话中修改主仓库文件仍被拦截，以便安全隔离不因权限模式而失效。

**为什么是这个优先级**：worktree 隔离是防数据破坏的安全机制（防止误写主仓库），与权限模式无关。同类先例是 `USER_INTERACTION_REQUIRED_TOOLS`——`AskUserQuestion` / `ExitPlanMode` 在 bypassPermissions 下同样必须到达用户。bypassPermissions 的语义是"跳过权限确认"，不是"跳过安全校验"。

**独立测试**：在 worktree 会话中通过 webview 或 CLI 将权限模式切换为 bypassPermissions，要求 AI 用 Write/Edit 修改主仓库（worktree 外）文件，验证操作被拒绝且出现 worktree 安全错误消息；再要求修改 worktree 内文件，验证正常写入。再在 daemon / stdio 宿主里跑一遍：`wave daemon create --worktree <name>` 或恢复一个已有 worktree 会话（这两个入口不带 worktree 名，会话只有工作目录），要求 AI 用 Write/Edit 修改主仓库文件，验证同样被拒绝。

**验收场景**：

1. **假设**我处于 bypassPermissions 模式且在 worktree 会话中（CLI `-w` 或 EnterWorktree 创建），**当** AI 调用 Write/Edit 修改主仓库（worktree 外）的文件时，**则**操作被拒绝，返回"Access denied: You are currently in a worktree session..."消息，且日志记录 Worktree safety violation。
2. **假设**我处于 bypassPermissions 模式且在 worktree 会话中，**当** AI 调用 Write/Edit 修改 worktree 内的文件时，**则**操作正常执行，无需任何权限确认（bypass 语义不变）。
3. **假设**我处于 bypassPermissions 模式但不在任何 worktree 会话中，**当** AI 调用 Write/Edit 修改任意文件时，**则**操作正常执行，无需权限确认（非 worktree 场景行为完全不变）。
4. **假设**我处于 acceptEdits 或 default 模式且在 worktree 会话中，**当** AI 调用 Write/Edit 修改主仓库文件时，**则**行为与现状一致，仍被 worktree 安全拦截。
5. **假设**会话由 stdio 宿主创建或恢复、工作目录在 worktree 内，但创建方没有声明 worktree 名（`wave daemon create --worktree`、daemon 重启后从磁盘恢复的会话、宿主重新打开的 worktree 会话），**当** AI 调用 Write/Edit 修改主仓库（worktree 外）的文件时，**则**操作同样被拒绝——写入范围由"会话工作目录本身是不是一个 linked git worktree"决定（读该目录 `.git` 文件里的 `gitdir` / `commondir`），与哪个入口创建、是否声明无关。

---

### 用户故事：陈旧临时 worktree 的自动清理（优先级：P1，对齐 Claude Code）

作为长期使用子代理隔离的开发者，我希望进程被意外终止后残留的临时 worktree 能按保留期自动清理，以便 `.wave/worktrees/` 不会在一次 Ctrl+C 之后无限堆积。

**为什么是这个优先级**：子代理的临时 worktree 只在子代理收尾时删除，而收尾是进程内逻辑——Ctrl+C、崩溃、宿主强杀都会跳过它，留下一份完整 checkout（含 `node_modules`）和一条临时分支。这是当前 `.wave/worktrees/` 唯一会无主增长的来源，每次泄漏的磁盘代价远高于会话记录。Claude Code 有等价的 `cleanupStaleAgentWorktrees`（按保留期扫描，只清自己创建的临时 worktree）。

**独立测试**：在一个仓库里造出若干子代理临时 worktree：一个干净且 mtime 超期、一个有未提交改动、一个有未推送提交、一个 mtime 较新、一个是当前会话正在使用的。触发启动清理，验证只有第一个被删除（目录与 `worktree-<name>` 分支都没了），其余全部保留；再放一个用户自己命名的 worktree（干净、超期），验证它不会被删。

**验收场景**：

1. **假设** `.wave/worktrees/` 下存在 wave 为子代理隔离创建的临时 worktree（名称带保留前缀 `sa-`），且 mtime 早于保留期 cutoff，**当**会话启动触发后台清理，**则**该 worktree 目录与其临时分支 `worktree-<name>` 必须被删除，并执行一次 `git worktree prune` 清掉残留元数据
2. **假设** worktree 里有未提交改动（含未跟踪的新文件）或存在未推送的提交，**当**清理执行，**则**必须保留——里面可能是子代理尚未合并的产出
3. **假设** worktree 是用户自己创建或命名的（CLI `-w`、`EnterWorktree`、桌面端新建 worktree 会话、daemon 后台会话），**当**清理执行，**则**无论多旧、多干净都不得删除——用户会话的工作树不是 wave 的临时产物
4. **假设** worktree 的 mtime 晚于 cutoff，**当**清理执行，**则**必须保留（mtime 反映最后活动时间；恢复被复用的临时 worktree 时刷新 mtime，避免刚恢复就被判陈旧）
5. **假设**当前会话本身就跑在某个 worktree 里（CLI `-w` / `EnterWorktree`），**当**清理执行，**则**必须跳过该 worktree
6. **假设**用户未设置 `cleanupPeriodDays`，**当**清理执行，**则**保留期为默认 30 天；为 `0` 时跳过清理（与[会话文件保留清理](../core/session-retention.md)共用同一个配置与同一套守卫：settings 损坏、或校验失败而该键被显式设置时整体跳过）
7. **假设**某个 worktree 的判定命令失败（git 报错、目录不可读、git 已不认这个 worktree），**当**清理执行，**则**必须跳过它而不是强删——判不清里面有什么就不动
8. **假设**清理过程中任一步出错，**当**执行结束，**则**只记 warn/debug 日志，不得抛异常或阻塞 Agent 启动
9. **假设** worktree 由 `WorktreeCreate` hook 创建（hook-based，路径由 hook 决定、可能不在 `.wave/worktrees/` 下），**当**清理执行，**则**不在清理范围内——其删除归 `WorktreeRemove` hook
10. **假设**子代理临时 worktree 的名称形如 `sa-<形容词>-<名词>-<三位数字>`，**当**用户在 `-w` / `EnterWorktree` / 桌面端输入 worktree 名称，**则**该前缀属于保留命名空间，用户不能用它命名自己的 worktree

---

### 边界情况

- **机器上没有 git 时会发生什么？** 操作失败并给出一句「缺少 git + 该平台的安装办法 + 装完重启应用」的提示（见「git 未安装时给出可执行的提示」故事）；不预检、不轮询、不自动重试。
- **当 worktree 目录已存在时会发生什么？** 系统应该报错或询问是否重用。
- **系统如何处理 worktree 创建期间的 git 错误？** 应显示清晰的错误消息并优雅退出。
- **如果用户不在 git 仓库中怎么办？** 未配置 `WorktreeCreate` hook 时 `-w` 标志应失败并显示错误消息；配置了 hook 时由 hook 创建（hook-based），`-w` 正常工作。
- **当 WorktreeRemove hook 失败或超时时会发生什么？** 非阻塞：错误仅被记录，wave 不执行 `git worktree remove` 也不重试，worktree 目录是否残留由 hook 脚本负责。
- **当 stdio RPC 传入的 git-based worktree 路径为符号链接或逃逸 repo root 时会发生什么？** 删除被拒绝并返回 RPC 错误，hook 不触发；hook-based worktree 跳过该 containment 校验（hook 拥有路径）。
- **当 worktree 内 checkout 了别的分支时删除会发生什么？** 只删除该 worktree 自己的临时分支 `worktree-<name>`，checkout 的那条分支与它的提交保留（对齐 Claude Code）；hook-based worktree 的删除由 hook 脚本自行决定。
- **当用户在会话内手动 `git worktree remove` 删除当前 worktree 目录时会发生什么？** 会话工作目录在下一次工具调用时自动回退到主仓库（原始 cwd），spawn 工具恢复可用，工具结果包含一次性回退提示；WorktreeRemove hook 不补触发（与 Claude Code 一致；该场景针对 git-based worktree，hook-based worktree 由 hook 负责删除、不存在 wave 侧的 git 移除）。
- **派生（Fork / `/branch`）与 worktree 的关系？** 派生不继承源会话的 worktree 归属：能同时持有两条会话的宿主（桌面端、daemon）为新会话另建一棵树，只有一条会话槽位的宿主沿用原树（判据与取舍见 `commands/branch-command.md`）。配置了 `WorktreeCreate` hook 的仓库不给派生建树——hook 只在人新建的会话里创建 worktree，派生被拒绝并说明原因（对齐 Claude Code）。
- **当后台清理撞上另一个进程正在用的临时 worktree 时会发生什么？** 由 mtime 与「工作区干净 + 无未推送提交」两道闸门兜住：正在被使用的 worktree 要么最近有改动，要么里面有内容，不会被判为陈旧。

## 假设

- 除「git 未安装时给出可执行的提示」故事外，其余故事均假定系统已安装 `git` 并可在环境的 PATH 中访问。
- 使用 `-w` 时当前工作目录是 git 仓库。
- 自动生成的名称遵循 `generateRandomName` 工具的 `adjective-adjective-noun` 模式。
- 对 git-based worktree，"Remove worktree"意味着执行 `git worktree remove --force` 并删除该 worktree 自己的临时分支（`git branch -D worktree-<name>`），以确保即使存在更改或分支未合并也能清理；worktree 内 checkout 的其它分支不在删除范围内；对 hook-based worktree 则由 `WorktreeRemove` hook 接管删除。
- WorktreeCreate/WorktreeRemove 是 replace 型钩子：配置 `WorktreeCreate` 后由 hook 创建 worktree（第一个成功 hook 的 stdout 返回 worktree path），配置 `WorktreeRemove` 后由 hook 接管 hook-based worktree 的删除；未配置时 wave 保持现有 git 行为，`WorktreeRemove` 对 git-based worktree 不触发。
- WorktreeRemove hook 的 JSON 输入仅包含官方字段（`session_id`、`transcript_path`、`cwd`、`hook_event_name`、`worktree_path`），worktree 名称由 hook 通过 `basename "$worktree_path"` 派生。
- WorktreeCreate hook 的 JSON 输入包含官方公共字段（`session_id`、`transcript_path`、`cwd`、`hook_event_name`）与 `name`（worktree 名）。
- 删除后台会话（stdio RPC）的 git-based worktree 前会校验路径：拒绝符号链接或解析后位于 repo root 之外的路径；hook-based worktree 跳过该校验（hook 拥有路径，repoRoot 为兜底值）。
- 手动删除当前 worktree 目录不触发 WorktreeRemove hook（与 Claude Code 一致）；会话通过 cwd 失效检测 + 自动回退到主仓库 + 一次性工具提示恢复，回退时清除已失效的 worktree 会话状态。
- 子代理的 worktree 隔离（`isolation: worktree` / `Agent` 工具参数，见 [子代理](subagent.md)）复用本节同一套创建与删除语义：hook 优先、git 兜底、复制 `settings.local.json` 与 `.worktreeinclude`、只删 `worktree-<name>`；区别在「无改动自动删、有改动保留并回报」，不做 CLI 退出对话框。收尾被跳过时残留的临时 worktree 由启动后台清理兜底（见「陈旧临时 worktree 的自动清理」）。
- 临时 worktree 的名称前缀 `sa-` 是保留命名空间，用来把「wave 自动创建、可自动清理」与「用户要的、永不自动删除」两类 worktree 区分开；用户会话的 worktree 名称生成规则（`adjective-adjective-noun`）与临时 worktree 的（`sa-adjective-noun-NNN`）因此不会撞形。
- 陈旧 worktree 清理与[会话文件保留清理](../core/session-retention.md)同源：同一个 `cleanupPeriodDays`、同一处启动后台触发、同一套「每进程一次」与配置损坏即跳过守卫。
