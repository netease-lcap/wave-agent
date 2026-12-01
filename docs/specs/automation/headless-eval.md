---
name: "无头评测支撑"
description: "把「跑一批 prompt、判定技能是否被触发」变成可编程能力：`-p` 增加 `--max-turns`、`--include-partial-messages`、`--skills` 白名单、`--no-session-persistence`，以及为兼容 CC 命令行的无操作 `--verbose`；含各自与 CC 的对齐/偏离说明、顺序保证与边界"
order: 50
---

# 功能规格说明：无头评测支撑

**创建日期**：2026-12-01

## 背景

插件市场要移植一个「造技能 + 量化评测技能」的技能（对应 Anthropic 官方 `skill-creator`）：它对一组 prompt 反复起 CLI、判定某个技能是否被触发、按命中率迭代技能描述。这件事必须在**真实 CLI** 上跑，所以要补的是 CLI 侧的四个开关，评测脚本本身落在插件市场仓库。

四个开关里三个是 CC 的同名真开关（`--max-turns`、`--include-partial-messages`、`--no-session-persistence`），一个是我方扩展（`--skills`，CC 无等价能力）。**能与 CC 同构就同构**，理由是插件侧脚本是从 `claude` 命令行的版本迁过来的，语义漂移会让评测结论不可比；确有偏离的，逐条在本规格里标注「有意偏离」并给出原因。

五个开关默认全关（`--verbose` 无行为），其余行为与今天逐字段一致。

## 用户场景与测试 _（必填）_

### 用户故事：无头运行能设回合上限（优先级：P1）

评测里最常见的结果是「模型没触发被测技能，而是直接开始干这件事」。没有上限时，这类 case 会一路跑到底：几十次工具调用、几分钟、真金白银。批量脚本希望「跑够 n 轮就停，我按结果判定」，而不是自己拿外部 SIGKILL 兜底——外部 kill 无法区分「到限」与「崩了」。

**为什么是这个优先级**：这是唯一能防跑飞的机制。`AIManagerOptions.maxTurns` 早就在 SDK 里、也真的会中断循环（`managers/aiManager.ts:3556`），缺的只是把它暴露到 `-p`。

到限的收尾**照抄 CC**：CC 的循环层是正常返回（`query.ts:1705` 返回 `{reason: "max_turns"}`，不抛错），但结果信封层判失败——`subtype` 为 `error_max_turns`、`is_error` 为真、`errors` 带 `Reached maximum number of turns (N)`、退出码 1（`QueryEngine.ts:851-874`、`cli/print.ts:971-973`）。「到限 ≠ 崩溃」靠 `subtype` 与新字段 `terminal_reason` 区分，而不是靠把失败说成成功。

**独立测试**：给一个只会连续调 `Bash` 的脚本化模型，跑 `wave -p "…" --max-turns 2 --output-format json`，确认进程自行结束、退出码 1、`result.subtype` 为 `error_max_turns`、`errors` 含 `Reached maximum number of turns (2)`、`terminal_reason` 为 `max_turns`；去掉该开关跑同一剧本，确认它一直跑到剧本耗尽且 `subtype` 为 `success`。

**验收场景**：

1. **假设** `--max-turns 2` 且模型每轮都要调工具，**当** 已发起 2 次模型请求时，**则** 不再发起第 3 次，`result` 的 `subtype` 为 `error_max_turns`、`is_error` 为 `true`、`errors` 里有一条字面为 `Reached maximum number of turns (2)`、`terminal_reason` 为 `max_turns`，进程退出码为 1
2. **假设** 到限路径，**当** 读 `num_turns` 时，**则** 它等于已发起的模型请求次数（即等于传入的 n）。成功路径的 `num_turns` 口径维持现状（按 assistant 消息累计），这处与 CC 的差异是既有偏差，不在本规格范围内统一
3. **假设** 未给 `--max-turns`，**当** 模型要跑 10 轮工具循环时，**则** 与今天一致（不受限），`subtype` 为 `success` 且不出现 `terminal_reason`
4. **假设** 用 `--output-format text` 且到限，**当** 进程结束时，**则** stdout 打印 `Error: Reached max turns (<n>)`（与 CC 同字面），退出码 1
5. **假设** 给了 `--max-turns 0`、负数或非整数，**当** CLI 启动时，**则** 立刻报错并以非 0 退出码结束，不进入任何模型请求。**这是相对 CC 的有意收紧**：CC 用 `argParser(Number)` 不校验，`0` 与非数字因 falsy 被静默当成「无上限」（`query.ts:1705`）
6. **假设** 主 agent 已到上限，**当** 它此前派生过子代理或后台任务时，**则** 子代理各自的回合上限不受影响（与 CC 一致：子代理上限取自其定义，`runAgent.ts:756`，父值不透传）
7. **假设** 到限发生在流式输出中途，**当** 进程结束时，**则** 已经流出的 `tool` / `assistant` 事件保持完整可解析（行内不截断），`result` 仍是最后一个事件

### 用户故事：工具调用一出现就能被看见（优先级：P1）

判定「技能被触发」只需要两件事：工具名是 `Skill`、参数里出现候选技能名。今天的 `stream-json` 只在参数**收齐之后**（`subtype: "start"`，即开始执行前）才给出 `name` 与 `input`，于是每个命中 case 都要等模型把参数吐完。评测脚本要的是「工具刚冒头就判、判完就杀」。

**为什么是这个优先级**：它直接决定单 case 的耗时与花费（N 条 query 乘 M 次重复）。SDK 侧的数据早就在：`start`（带工具名、参数为空）与 `streaming`（参数增量）三条后端都会发出来（`services/aiService.ts:1089-1123`、`services/responsesApi.ts:436-460`、`services/anthropicMessagesApi.ts:628-676`），是 print 层主动丢弃的（`packages/code/src/utils/printOutput.ts:192-231`）。

**与 CC 的关系（须知）**：CC 的同名开关发的是 `type: "stream_event"` 包裹厂商原始事件——工具名与 id 在 `content_block_start.content_block`、参数增量在 `content_block_delta.delta.partial_json`、分流键是 `index`（`QueryEngine.ts:818`、`services/api/claude.ts:2299-2303`）。我方沿用自家的 `tool` 信封加两个 subtype（也就是 `docs/specs/ui/print-mode.md:147` 已经写明的「中间事件与 CC 不同构」），好处是判定不需要理解厂商事件、且 `delta` 带 `tool_use_id` 比 CC 的 `index` 更适合并发工具调用。**代价是：从 CC 移植的判定代码必须改写三处判据**（外层 `stream_event` 改 `tool`、`content_block_start` 改 `subtype: "begin"`、`delta.partial_json` 改 `input_delta`），这一点必须写在插件侧脚本的迁移说明里，不能说成「脚本可原样搬」。

另外 CC 有一条前置约束我方没有：`claude -p --output-format stream-json` 必须配 `--verbose`（`cli/print.ts:787-792`），而 wave 的 CLI 是 `.strict()`。为了让从 CC 抄来的命令行不删参数也能跑，`--verbose` 被接受为**无操作开关**。

**独立测试**：开 `--include-partial-messages` 跑一个必调 `Skill` 的剧本，确认首个工具相关事件是 `subtype: "begin"` 且带 `name` 为 `Skill`；随后 `delta` 事件累计拼接后能得到完整 JSON 参数；关闭该开关时同一运行没有 `begin` / `delta`；另外单独跑一次带 `--verbose` 的命令行，确认它能启动且输出与不带时逐字节一致。

**验收场景**：

1. **假设** 开启了 `--include-partial-messages` 且格式为 `stream-json`，**当** 模型开始产出一个工具调用时，**则** 先发出 `type` 为 `tool`、`subtype` 为 `begin` 的事件（含 `message_id`、`tool_use_id`、`name`，不含 `input`），再发出零到多条 `subtype` 为 `delta` 的事件（含 `message_id`、`tool_use_id`、`input_delta`；`input_delta` 为空串的帧不写）
2. **假设** 同一次工具调用走到执行，**当** 把该 `tool_use_id` 的事件按序排列时，**则** 顺序恒为 `begin` → `delta` 若干 → `start` → `end`；且 `end` **只在执行结束（含权限拒绝）时发出**，模型侧内容块收尾不得产生 `tool/end`——注意现有实现里 Messages 后端会在 `content_block_stop` 发一个执行前的 `stage: "end"`（`services/anthropicMessagesApi.ts:677-687`），而 print 层对任何 `end` 都写事件并建记录、随后 `running` 会被 `printOutput.ts:197-199` 的去重吞掉，实现时必须把这两件事分开
3. **假设** 没开 `--include-partial-messages`，**当** 任何工具被调用时，**则** 输出里不出现 `begin` / `delta`，其余事件与今天逐字段一致
4. **假设** 给了 `--include-partial-messages` 却没给 `-p --output-format stream-json`，**当** CLI 启动时，**则** 报错退出（与 CC `main.tsx:1847-1852` 同档），不做静默降级
5. **假设** 命令行里带了 `--verbose`（CC 的必需项），**当** 运行任何 `-p` 场景时，**则** 该参数被接受且不改变任何行为与输出（wave 不要求它，只是不再 `.strict()` 报错）
6. **假设** 工具调用被权限直接拒绝（没有执行），**当** 消费事件流时，**则** 仍然只有 `begin`（加可能的 `delta`）与 `end`，没有 `start`——与今天「被拒只有 `end`」的既有约定一致
7. **假设** 脚本要判定技能是否触发，**当** 实现判定逻辑时，**则** 只看 `tool_use` 的 `name` 与参数增量，不落到 `tool_result` 上：我方技能正文由 `tool_result` 承载（`tools/skillTool.ts:242-262`），CC 的 `tool_result` 只有 `Launching skill: <name>`；参数名也不同（我方 `skill_name`，CC 是 `skill`）

### 用户故事：评测环境的技能清单可收窄到被测的那一个（优先级：P1）

技能清单是按会话下发的一段文本，单条描述裁到 250 字符、总预算约 8000 字符（`utils/skillListing.ts:74-95`）。评测要求模型**看到的描述就是被评的那条**：一旦清单超预算，候选描述会被压缩甚至只剩名字，评出来的命中率就不是真实命中率。而今天的 `--skills-sources ""` 只能关掉 user / project，内置技能与已安装插件带来的技能恒定在场；目标用户恰恰是装了插件的人，名单必然比评测机上更挤。

**为什么是这个优先级**：评测结论的可信度全押在这条上，顺带它也让每次运行的清单更短（更省 token、更稳）。

**这是我们新增的能力，不是对齐 CC**：CC 没有「只让模型看到指定技能」的任何等价物——agent 定义里的 `skills` 是**预加载**（把正文塞进上下文，清单照旧全量，`runAgent.ts:577-650`）、`--disable-slash-commands` 只是名义全关（`-p` 里清单与 `Skill` 工具都还在）、`--disallowed-tools Skill` 只有整工具粒度、`Skill(name)` 规则只拦执行不拦可见性（`SkillTool.ts:432-497`）。

CC 官方 `skill-creator` 的做法是：在 `.claude/commands/` 下临时写一个唯一名的 command 文件、按唯一名子串判命中（`scripts/run_eval.py:51-76`）。它把候选描述直接丢进清单，**恰恰落在本故事要避开的截断坑里**（非 bundled 条目超预算先被裁）。我方评测跑在用户机器上，不往用户工作区写文件也更合适。

**独立测试**：在工作目录放两个技能，用 `--skills` 只留其中一个跑一次，确认 `stream-json` 的 `init` 事件里 `skills` 只列出该名；再让模型强制调用被排除的那个技能，确认调用返回「技能不存在」类错误，且**报错体里不出现被过滤的技能名**。

**验收场景**：

1. **假设** 名单里给两个技能名，**当** 会话启动时，**则** 只有这两个技能进入模型可见清单；内置技能、插件技能、user / project 技能中未被列出的都不出现（名单**压过**来源，不是与来源求交集）
2. **假设** 名单为空串，**当** 会话启动时，**则** 模型可见清单里一个技能都没有，模型调用 `Skill` 一律拿到「技能不存在」错误
3. **假设** 名单里写了当前并不存在的名字，**当** 会话启动时，**则** 不报错、不中断运行，`init` 事件回显**实际生效**的名单（字段名与 CC 的 `init.skills` 同形，CC 侧见 `coreSchemas.ts:1477`；我方 init 目前没有该字段），脚本据此自证而不是靠猜
4. **假设** 被测技能来自插件，**当** 写名单时，**则** 必须用带前缀的名字（形如 `plugin:name`），与清单里显示的名字一致；只写裸名视为未命中
5. **假设** 主 agent 派生子代理，**当** 子代理这一轮组装自己的上下文时，**则** 继承同一份名单。这条**与 CC 方向相反**（CC 的技能清单是 per-agent 的，`attachments.ts:2608-2611`），是我方为评测有意为之：子代理不该看到评测外的技能
6. **假设** 名单外的技能名被调用，**当** 生成「技能不存在」报错时，**则** 报错体不得列出被过滤掉的技能——现有报错自带 `Available skills:` 全量段且描述未截断（`managers/skillManager.ts:1004`、`:1166-1178`），所以过滤必须作用在 `getAvailableSkills()` 这一层，而不只是清单渲染层

### 用户故事：批量评测不污染会话列表（优先级：P1）

N 条 query 乘 M 次重复意味着几百条一次性会话写进 `~/.wave/projects` 下按工作目录分的那层，用户下次开 CLI 看到满屏「hi」「test」会话。换假 `HOME` 是常见绕法，但那会连带让 `~/.wave/auth.json` 消失（SSO 分支胜出、`WAVE_BASE_URL` 被忽略），评测机反而要多配一套凭据。用户要的是「这次运行别留痕」。

**为什么是这个优先级**：这是插件用户的体感底线，且没有替代方案能做到「既不落盘、又照常复用登录态」。

**与 CC 的关系**：CC 有同名 flag，且只允许配 `-p`（否则直接报错，`main.tsx:1855-1859`）；实现是单一全局布尔闸加两个执行点——每条 entry 追加前、以及**唯一会创建文件的物化点**（`utils/sessionStorage.ts:974-981`、`:1128-1131`），子代理 sidechain 走同一闸（`:1451-1462`）。我方照这个结构实现。

**独立测试**：记录 `~/.wave/projects` 下文件清单，跑一次带 `--no-session-persistence` 的 `-p`，确认该次运行没有新增任何文件与目录；同一命令去掉该开关再跑，确认新增了一条。

**验收场景**：

1. **假设** 带 `--no-session-persistence` 跑完一次 `-p`，**当** 检查 `~/.wave/projects`，**则** 该次运行没有新增任何文件或目录（含子代理那份转录）。**比 CC 更强的一处**：CC 在同样开关下仍会写 `subagents/agent-*.meta.json`（`sessionStorage.ts:283-288`），我方不写任何东西
2. **假设** 同一次运行，**当** 读 `stream-json` 的 `init` 事件时，**则** 带 `persist_session` 为 `false`（这是我方新增字段，CC 的 init 没有，`utils/messages/systemInit.ts:53-100`）；`result` 里照常给出 `session_id`、`usage`、`num_turns`、`tool_calls`（统计数据来自内存，与 CC 一致：`QueryEngine.ts:1092-1103`）
3. **假设** 同时给了 `--no-session-persistence` 与 `-c` / `--restore`，**当** CLI 启动时，**则** 报错退出并说明二者互斥。**这是相对 CC 的有意收紧**：CC 允许这种组合（从磁盘读进来、内存里继续跑、这次不写回，`cli/print.ts:4906`、`:4952`），我方判定「恢复了却不落盘」是半截语义，宁可启动即拒
4. **假设** 运行里派生了子代理或后台任务，**当** 它们结束时，**则** 它们各自的转录同样不写；子代理结果仍通过工具结果与通知正常回传
5. **假设** 运行中途失败（模型报错或用户取消），**当** 进程退出时，**则** 同样不留下部分转录文件（不在退出路径补写）
6. **假设** 该开关与 `-p` 之外的模式同用，**当** CLI 启动时，**则** 报错退出（与 CC 同一档约束）

### 用户故事：这些开关合起来能跑一次可信的批量评测（优先级：P1）

把它们拼起来是一个具体动作：对每条 query 各起一次命令行——`-p` + `--output-format stream-json` + `--include-partial-messages` + `--skills <候选技能名>` + `--max-turns 3` + `--no-session-persistence` + `--permission-mode bypassPermissions`（带不带 `--verbose` 都不影响，它无操作）。在 `begin` / `delta` 阶段判定是否命中，命中即杀进程，最后按 `terminal_reason` 与 `subtype` 区分「未命中」「到限」。

**为什么是这个优先级**：单看每个开关都能用，但评测的信任来自几者同时成立——少了任何一个，结论都会偏（被截断的描述、被拒的后续工具、被污染的环境、跑飞的 case、被误读的到限）。

**独立测试**：用 `verifier-cli` 的脚本化模型跑 3 条 query（2 条应命中、1 条不应命中），确认命中率 2/3 可复现，且每次运行后主目录下都没有新转录。

**验收场景**：

1. **假设** 按上面的命令行跑 3 条 query，**当** 汇总结果时，**则** 每条都能从 `begin` / `delta` 事件里判出「是否调用 `Skill` 且参数含候选技能名」，不依赖 `start` 之后的执行结果
2. **假设** 某条 query 没触发技能，**当** 它跑到 `--max-turns` 上限，**则** 该 case 记为未命中——判定依据是 `subtype` 为 `error_max_turns` / `terminal_reason` 为 `max_turns`，与「模型报错」的 `error_during_execution` 区分开
3. **假设** 一条 query 命中后立刻 kill，**当** 检查该次运行的残留时，**则** 既没有转录文件，也不影响下一条 query（并发跑也不互相干扰）
4. **假设** 一条 query 因为权限没配好而以 `error_during_execution` 结束，**当** 汇总时，**则** 它既不算命中也不算未命中，而是被单独计为「环境故障」——三条路径（命中 / 到限 / 故障）互不混淆

## 设计要点

- **`--max-turns <n>`**：与 CC 同口径——`n` 是**最多发起的模型请求次数**，只作用于主 agent 的回合循环，不向子代理继承。收尾对齐 CC：`subtype` 为 `error_max_turns`、`is_error` 为 `true`、`errors` 带 `Reached maximum number of turns (<n>)`、新增 `terminal_reason` 为 `max_turns`、退出码 1；text 模式 stdout 打印 `Error: Reached max turns (<n>)`。**不挪用 `stop_reason`**：CC 的 `stop_reason` 始终表示模型的结束原因（`end_turn` / `tool_use` / `max_tokens`），我方信封目前没有该字段，属既有缺口，本规格不补。非法值启动即报错，比 CC 严格（CC 不校验，`0` 与非数字被当成无限制）。`terminal_reason` 只实现 `max_turns` 一档取值，其余情形不出现（CC 的值域更大，未对齐）。
- **`--include-partial-messages`**：与 CC 同名、同样只在 `--print` + `--output-format stream-json` 下可用（否则报错退出），但**事件形状不同构**——CC 发 `type: "stream_event"` 包裹厂商原始增量事件，我方发 `tool` 下的两个 subtype：`begin`（`tool_use_id` + `name`，无 `input`）与 `delta`（`input_delta` 增量，按 `tool_use_id` 累计）。既有 `start` 保持「参数已收齐、即将执行」的含义不变。从 CC 移植的脚本必须改判定函数的三处判据，并注意参数名差异（我方 `skill_name`）。
- **`--verbose`**：接受但无操作。存在的唯一理由是从 CC 抄来的命令行（`claude -p --output-format stream-json --verbose`）不必删参数就能在 wave 上跑；它不改变任何输出与行为，也不成为任何能力的必需前置。
- **`--skills <names>`**：**不是 CC 能力**，是我方扩展。与 `--skills-sources` 正交——sources 决定「从哪发现」，名单决定「留哪些」，先发现后过滤。名单是白名单（名字取自清单，插件技能带 `plugin:name` 前缀），空串表示一个都不留。生效名单经 `init.skills` 回显（与 CC 的 init 字段同形），写错名字不会静默。过滤作用在 `getAvailableSkills()` 层，清单与报错体一并收窄。
- **`--no-session-persistence`**：取 CC 同名 flag 的语义与「只配 `-p`」的约束：本次运行不写主转录、不写子代理转录、不写任何索引，统计仍来自内存。**有意收紧一处**：与 `-c` / `--restore` 同给时报错退出（CC 允许）。**有意更严一处**：CC 仍会写 `subagents/agent-*.meta.json`，我方不写。
- **兼容性**：五个开关默认全关，既有 print 模式契约（事件顺序、字段形状、stderr 静默）不变。`docs/specs/ui/print-mode.md` 里「中间事件与 CC 不同构」的结论仍然成立，只需在该 spec 的 stream-json 事件清单里补上 `begin` / `delta` 两个 subtype（注明由 `--include-partial-messages` 独占）。

## 非目标

- 成本与价格：不引入价目表（多后端、私有化价格不同），评测报 tokens 与 `num_turns`。需知情：CC 在关掉持久化后仍报 `total_cost_usd`（`QueryEngine.ts:1092`），我方不报，插件侧脚本要用 `usage` 自行计价
- `--input-format stream-json`（单进程多 case）：dev 下每次冷启动约 2 秒，30 条乘 3 轮约 3 分钟固定开销，暂不值得为此改造输入协议
- 评测脚本、评分、报告与 viewer 本身：落在插件市场仓库的技能里，本规格只提供它们依赖的开关
- 与 CC 的事件形状同构（`stream_event` 透传）：本规格选自家 `tool` 信封，理由见上；将来若要真同构，可另开一档
- 转录格式变更、`--output-format` 其他档位的行为、`--verbose` 的真实语义（我方只接受该参数、不做任何富化）
