import {
  AGENT_TOOL_NAME,
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  REPL_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { ToolBlock } from "../types";

/**
 * **允许工具名让位的那批工具**：我们自己声明了「参数里的 `description` 就是给人
 * 看的一句话摘要」的工具。判据因此是白名单，不是「参数里有没有 `description`
 * 这个键」（2026-12-08 用户定案）。
 *
 * 为什么必须是个集：第三方工具的 `description` 是它自己的 schema 字段 —— MCP 的
 * `mcp__server__tool`、插件工具常常拿它装工单标题、评审意见、代码正文这类长度与
 * 语义都不可控的内容，而工具名才是它唯一稳定的身份（哪个连接器、哪个动作）。把
 * 我们自己的「摘要语义」外推到别人家的字段上，换来的是卡头上出现一段和「此刻在
 * 跑什么」无关的正文、同时丢掉唯一能认出这次调用的信息。集外的工具一律
 * 「工具名 + `compactParams`」，参数里的 `description` 完全不参与 —— 哪怕它叫
 * description、哪怕它很长。
 *
 * 将来的加法：新增内置工具、且它的 `description` 确实就是「给人看的一句话」，
 * 把它加进这里。名字用 `wave-agent-sdk/constants` 里的常量（本文件六项全部有），
 * 不要另抄一份字符串字面量。
 */
const DESCRIPTION_AS_HEAD_TOOLS: ReadonlySet<string> = new Set([
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  REPL_TOOL_NAME,
  AGENT_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
]);

/**
 * 这次调用自己给的那段「人话描述」：参数里 `description` 单行化之后的结果。
 * 只对 `DESCRIPTION_AS_HEAD_TOOLS` 里的工具返回，其余一律当「没有」。
 *
 * **这次调用进入过执行阶段才返回**（`running` 或 `end`；2026-12-08 用户定案，同日
 * 又拍板把口径顺延到 `end`）—— 同一次调用从 `running`（跑之中）走到 `end`
 * （跑完之后），卡头文案都是这一段，于是这一步不会出现「描述 → 工具名 + 描述」那
 * 一次跳变（文案与宽度都跳）。`start` / `streaming` 是参数还在传的那几秒，一律
 * 当「没有」：先写工具名、参数到了再补上，同一次调用就在卡头上变两次宽度
 * （2026-12-15 用户报的抖）。
 * 判空三种全部当「没有」：非字符串、空串、纯空白 —— 卡头写一句空话比写工具名还不如。
 *
 * 参数是模型给的**原始 JSON 参数串**（`aiManager` 在 `running` 那一帧写进块），
 * 不是结构化对象：解析失败一律当「没有」——bash 模式的 `!` 命令整串就是命令
 * 本身，没有 JSON 可言。
 *
 * 空白归一与 shell 工具的 `formatCompactParams` 同一口径（`oneLineLabel`：连续
 * 空白压成一个空格、去首尾）：`TaskCreate` 的 description 常常是多段文本，原样
 * 进卡头会撑成一条带换行的行。长度不在这里截 —— 两处都恒为一行，放不下时交给
 * 各自的 CSS，而**两处截法不同**（所以别把「不吐省略号」当成这层的性质）：折叠卡
 * 卡头放不下时是切掉、右端 14px 渐隐（`mask-image`，2026-12-05 起不吐省略号）；
 * 工具行是省略号（`styles/Message.css` 的 `.tool-block-text` 就是
 * `text-overflow: ellipsis`，单一行的既有行为，本次没动）。
 *
 * 「有没有 description」与「卡头写哪一段」这两层都只有这一份：聚焦视图收起的
 * 折叠卡卡头（`utils/focusItems` 的 `lastStartedToolLabel`）与工具行卡头
 * （`components/Message` 的 `renderToolBlock`）都调 `executedToolHead`，各自只
 * 决定「要不要显示工具名」，不各写一份。结算态（这一轮结束后卡头换成活动量）
 * 不由它管，一个字都不动。
 */
type DescriptionSource = Pick<ToolBlock, "stage" | "parameters" | "name">;

/**
 * 解析结果按块的对象身份缓存：`chatReducer` 只给真正变了的块造新对象
 * （`{ ...block }`），已经跑完的块跨帧、跨重建都是同一个引用。流式期间每个分片
 * 都会重渲染消息、每个分片都要重算折叠卡，没有这层缓存就得把 `Write` 的整份文件
 * 正文、`Edit` 的 old+new 一次次重新 `JSON.parse`（1 KB 约 1µs，几十 KB 到 MB
 * 就是每帧几十微秒到几毫秒，而其中绝大多数结果根本用不上）。
 */
const descriptionCache = new WeakMap<DescriptionSource, string | undefined>();

export function executedToolDescription(
  block: DescriptionSource,
): string | undefined {
  if (descriptionCache.has(block)) return descriptionCache.get(block);
  const label = readDescription(block);
  descriptionCache.set(block, label);
  return label;
}

/**
 * 这次调用在卡头上要写的那段文案：`compactParams` 优先，它为空才用参数里那段
 * `description`（任务管理那几个动作没有 formatter，摘要恒为空串）。
 *
 * 返回 `undefined` ＝ 卡头走「工具名 + 参数摘要」那条老路 —— 那是调用点自己的事；
 * 这份兜底只写在这里，两个调用点不各写一份。
 */
export function executedToolHead(
  block: Pick<ToolBlock, "stage" | "parameters" | "compactParams" | "name">,
): string | undefined {
  const described = executedToolDescription(block);
  return described ? block.compactParams || described : undefined;
}

function readDescription(block: DescriptionSource): string | undefined {
  if (block.stage !== "running" && block.stage !== "end") return undefined;
  // 集外的工具：工具名照旧摆在卡头上，参数里的 `description` 不进卡头、也不进
  // 会话内查找的可搜文本（两边同一判据，见 utils/transcriptFind）。
  if (!block.name || !DESCRIPTION_AS_HEAD_TOOLS.has(block.name))
    return undefined;
  if (!block.parameters) return undefined;
  let args: unknown;
  try {
    args = JSON.parse(block.parameters);
  } catch {
    return undefined;
  }
  if (!args || typeof args !== "object") return undefined;
  const description = (args as Record<string, unknown>).description;
  if (typeof description !== "string") return undefined;
  const label = description.replace(/\s+/g, " ").trim();
  return label.length > 0 ? label : undefined;
}
