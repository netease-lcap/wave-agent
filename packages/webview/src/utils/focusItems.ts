import {
  REPORT_FINDINGS_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { Message, MessageBlock } from "../types";
import { readDeliveredFiles } from "./deliveredFiles";

/**
 * Focus 视图的布局项。
 *
 * 切分单位**随这一轮的状态切换**（spec ui/focus-view.md 头部定案）：
 *
 * - **进行中**按助手文本块切分：非空文本块、成功交付的文件卡片、通知行是
 *   「结果」，各自常驻成行；夹在它们之间的过程块（工具调用、思考、以及**轮中
 *   压缩后还有后续过程**的那颗压缩块）收进一张折叠卡；**这一轮还在跑时，刚落
 *   地、后面还没接上过程的压缩块不占行**（它多半是自动压缩，下一块一到就进卡，
 *   先露一行再收走就是「闪一下」）。所以一条消息可能被切成多段、一段过程也
 *   可能跨几条消息 —— 行粒度因此是「片段」而不是「消息」。
 * - **已结束的轮**收成「一张卡 + 最后一段叙述」：除这一轮最后一段非空文本
 *   外，前面那些叙述与所有过程块一起进同一张卡；交付内容、通知行与**落在轮尾
 *   的压缩块**仍留卡外（会把整轮卡切开）。两种状态的卡组成都按这一轮的形状算、
 *   不看 `isStreaming`，所以轮结束塌缩时卡不会散成两张（见 `foldableCompactions`）。
 *
 * 两种形态共用同一套片段与卡：形态差异只在「叙述算结果还是算过程」，渲染层
 * 与虚拟列表一个字都不用改。
 *
 * 折叠**只改变布局项**，不改变消息本身：收起态一张卡收成一行，展开态把卡里的
 * 过程片段各自放回列表 —— 两种情况都由虚拟列表按行窗口化。参考实现 Claude
 * 桌面端 6.28899.6 的行粒度本来就是 step（文本 step 常驻、过程 step 卷起），
 * 本规格与它对齐；此前「一轮一张卡、只留轮尾答复」的做法已作废。
 */
export interface FocusFoldItem {
  kind: "fold";
  /** 虚拟列表的行 key（`focus-fold:<卡内首段过程的片段 id>`），跨轮不重复。 */
  key: string;
  /**
   * 卡内的片段（已按块切过）：过程块，以及结算轮里被折的中间叙述。
   *
   * 只用于卡头的计数与「有没有思考」的判定 —— 卡内内容不从这里渲染。声明展开
   * 态后，这些片段由 `FocusMessageItem` 各自成行（带 `foldKey`）。
   */
  messages: Message[];
  /** 卡覆盖了哪些消息（去重、升序）：reveal 据此把「目标所在的卡」一起展开。 */
  coveredMessageIndexes: number[];
  /** 覆盖的可见消息下标区间（闭区间）。 */
  startMessageIndex: number;
  endMessageIndex: number;
  callCount: number;
  errorCount: number;
  hasReasoning: boolean;
  /**
   * 这张卡是「这一轮还在跑」的最后一张卡：窗口里最后那一轮、且宿主那边确实还在跑
   * （`isStreaming`）—— 判据只有运行时信号，不掺消息形状。同一轮里更靠前的卡
   * 永远是结算态。
   */
  live: boolean;
  runningToolName?: string;
  /**
   * 这一轮开始的时刻（Unix ms）：进行态卡头行尾的秒数从它算起（spec
   * ui/focus-view.md 场景 3）。
   *
   * 只有 `live` 的卡带它；结算卡不带（时长只属于进行态）。起点取这一轮第一条
   * 助手消息的 `timestamp`（SDK 在流开始时写入）——工具块没有开始时间，一轮里
   * 也不一定有思考，消息时间是每一轮都有的那个。切会话再切回来时消息由宿主原样
   * 重推，这个值不变，所以秒数接着累计，不归零。
   */
  liveStartedAt?: number;
}

export interface FocusMessageItem {
  kind: "message";
  key: string;
  /**
   * 片段消息：只带这一段里的块，id 带 `:b<首块下标>` 后缀。
   *
   * 同一条消息被切成多段时必须换 id —— 同一视图里不能出现两条同 id 的行，
   * 虚拟列表的 key 与 `data-measured-message-id` 都会撞。
   */
  message: Message;
  messageIndex: number;
  /**
   * 展开的折叠卡里的过程片段：它属于哪张卡（`FocusFoldItem.key`）。
   *
   * 只有展开态才有这个标记 —— 收起态卡里的片段没有自己的行。它只给渲染层
   * 分「卡内行 / 卡外行」用：卡外行在聚焦视图下不画时间线节点，卡内行要画
   * （与普通视图的行同款）。
   */
  foldKey?: string;
  /**
   * 源消息的「消息尾」片段：折叠后它可能不是这一行的最后一条，但消息级操作
   * （「把本轮转到后台」）只该出现一次，且要挂在**看得见**的那一段上。
   */
  messageTail?: boolean;
}

/**
 * 转录被截断时列表顶端那一行说明（「更早的消息无法显示」）。
 *
 * 它是一行**布局项**而不是列表外的一张浮层：只有落进虚拟列表，它才跟正文一起
 * 滚动、一起参与填窗测量，也不会盖住第一条消息（行的绝对定位决定任何流内的
 * 兄弟节点都会被压在同一处）。
 */
export interface FocusNoticeItem {
  kind: "notice";
  /** 虚拟列表的行 key：全局只有一个这条说明。 */
  key: string;
  text: string;
}

/**
 * 压缩进行中的临时块。它不是一条消息，但和「更早的消息无法显示」那条说明一样
 * 是一行**布局项**：只有落进虚拟列表，行的左内衬、gutter 里的节点、竖线的起
 * 收、轮间留白、纵向坐标才由同一套机制算出来 —— 真实摘要块就地替换它时几何
 * 天然重合，不靠任何手工补偿。
 */
export interface FocusCompactionItem {
  kind: "compaction";
  /** 虚拟列表的行 key：全局只有一个这条临时块。 */
  key: string;
  /**
   * 折进某张卡时带上卡的 key（只有展开的卡才会为它生成这一行）。
   *
   * 与「压缩进行中」这颗临时块同一套摆放规则：它是这一轮的过程，落在卡内、
   * 卡外不多一行；只有这一轮没有可折叠的过程（没有卡）时才退回列表末尾。
   *
   * **已落地的压缩块**（`MessageBlock` 的 `compact`）另算：这一轮在它之后没有
   * 过程块时（压缩就是这一轮最后一件事），它自成一行留在卡外、会把整轮卡切开
   * （见 `foldableCompactions` 与 `blockRole` 的 `foldCompaction`）。
   */
  foldKey?: string;
}

/**
 * 展开的卡末尾那一行「收起」。
 *
 * 它是一条独立的布局项，不是卡的一部分：展开态卡内片段各自成行、彼此独立测量，
 * 收起行必须落在它们之后、成为列表里真实的一行 —— 这样它跟着内容一起被窗口化、
 * 一起滚动，长卡滚到底部就能就地收起，不必再滚回头部。
 *
 * 参考实现 Claude Code VS Code 扩展 2.1.333 同款：focus-fold-end-row，文案
 * Collapse，类名与卡头是同一个 focusFoldRow（hover 只降透明度、没有按钮底板）。
 * 那边只在有卡内行时才渲染；这边的判据是「展开即有卡内行」—— 只有思考块的过程组
 * 在这边也是一张卡（那边不折成卡），少这一行就是个漏口。
 */
export interface FocusFoldEndItem {
  kind: "foldEnd";
  /** 虚拟列表的行 key：focus-fold-end:<卡的 key>。 */
  key: string;
  /** 属于哪张卡：点它收起这张卡，焦点交回卡头。 */
  foldKey: string;
  /** 卡头文案（同 foldLabel）：只给 aria-label（「收起 …」）用。 */
  label: string;
}

export type FocusItem =
  | FocusFoldItem
  | FocusMessageItem
  | FocusNoticeItem
  | FocusCompactionItem
  | FocusFoldEndItem;

export interface FocusItems {
  items: FocusItem[];
  /**
   * 可见消息下标 → 这条消息**第一条可见片段**所在的行。收起态下如果第一条片段
   * 在卡里，这里就是卡头行；展开态下是卡内第一段的行。没有可见片段时为 -1。
   */
  rowIndexByMessageIndex: number[];
}

/**
 * 这一块在聚焦视图里是「结果」（常驻成行）还是「过程」（折进卡）。
 *
 * - `kept`：非空文本块、通知行、成功交付的文件卡片、已完成的发现清单、助手消息
 *   上的图片、以及这一轮**后面没有过程**的压缩块 —— 都是给人看的结果，折进卡里
 *   用户就看不见/点不到了。
 * - `process`：工具调用、思考、以及后面还有过程的压缩块 —— 这一轮「做了什么」。
 * - `narration`：**结算轮里被折进卡的那几段叙述**（除这一轮最后一段之外的
 *   非空文本块）。它和 `process` 一样进卡、展开后一样成行，只是不参与「卡的
 *   身份」（见 `foldKeyOf`），所以单独成一档而不并进 `process`。
 * - `null`：渲染不出东西的块（空白文本、空白思考、`file_history`、
 *   `task_notification`）。既不常驻也不进卡，也不构成切分点 —— 否则会凭空
 *   多出一个空行或把一段过程切成两段。
 */
type BlockRole = "kept" | "process" | "narration" | null;

/**
 * 这一块是不是「已经交付成功的文件卡片」（spec ui/focus-view.md「交付内容」）。
 *
 * 交付内容属于「结果」而不是「过程」：折进卡里用户既看不见也点不到，交付就
 * 等于没发生。判据与 Message 的渲染分支同源 —— 同一个工具名、同一份解析
 * （`readDeliveredFiles`），只有这一块已经结束、没报错、且真解析出文件才算。
 * 还在跑、失败、被拒、被中断的一律当普通过程，留在卡内。
 */
function isDeliveredFileBlock(block: MessageBlock): boolean {
  if (block.type !== "tool") return false;
  if (block.name !== SEND_USER_FILE_TOOL_NAME) return false;
  if (block.stage !== "end" || block.error || block.success === false) {
    return false;
  }
  return readDeliveredFiles(block).files.length > 0;
}

/**
 * 这一块是不是「已经完成、该留在卡外」的发现清单（`/code-review` 的交付）。
 *
 * 判据与 {@link isDeliveredFileBlock} 同档：这一块已经结束、没报错、且工具没标
 * 失败才算 —— 还在跑、失败、被拒、被中断的一律当普通过程。清单条数为 0 也是
 * 结论（「没有发现」就是这次审查的答案），所以这里不看条数、也不解析 `data`。
 */
function isFindingsReportBlock(block: MessageBlock): boolean {
  if (block.type !== "tool") return false;
  if (block.name !== REPORT_FINDINGS_TOOL_NAME) return false;
  return block.stage === "end" && !block.error && block.success !== false;
}

/**
 * 结果类工具调用：成功了就常驻卡外，不进卡也不计入卡头计数。
 *
 * 「结果」而不是「过程」的判据是同一个 —— 折进卡里用户既看不见也点不到，交付
 * 就等于没发生（spec ui/focus-view.md「交付内容」「发现清单」）。
 */
function isKeptToolBlock(block: MessageBlock): boolean {
  return isDeliveredFileBlock(block) || isFindingsReportBlock(block);
}

function blockRole(
  message: Message,
  block: MessageBlock,
  /** 这一段文本属于「结算轮里被折的叙述」。只对 `text` 块有意义。 */
  foldNarration: boolean,
  /**
   * 这颗压缩块算过程（由 `foldableCompactions` 按这一轮的**形状**提前算好）。
   *
   * 不看 `isStreaming`：那样同一张卡的组成会在轮结束那一帧变一次 —— 轮中压缩
   * 的那一轮被切成两张卡、卡头计数各半，卡的身份也跟着换锚点。
   *
   * 不算过程时它留卡外自成一行（这一轮还在跑时连行都不生成，见 `splitMessage`）。
   * 理由是「只有压缩块的一轮」折起来一行也没省，
   * 卡头只会剩下兜底「过程」：用户既看不出这里发生过上下文压缩，还得多点一次
   * 才看得见。参考实现同一口径（Claude 桌面端 6.28899.6 的
   * `compacted: { rollUp: "rolls-up", when: "compaction-while-claude-works",
   * otherwise: "stands-alone" }`，`c06cf64bb-DhqFqVjl.js`）。
   */
  foldCompaction: boolean,
): BlockRole {
  switch (block.type) {
    case "text":
      if (!block.content?.trim()) return null;
      return foldNarration ? "narration" : "kept";
    case "notice":
      return "kept";
    case "image":
      // 助手消息上真带图片地址的 image 块会渲染出来（见 utils/timelineBlocks
      // 的 rendersNothing 同源判据）：它同样是给人看的结果。
      return message.role === "assistant" && block.imageUrls?.length
        ? "kept"
        : null;
    case "tool":
      return isKeptToolBlock(block) ? "kept" : "process";
    case "reasoning":
      return block.content?.trim() ? "process" : null;
    case "compact":
      return foldCompaction ? "process" : "kept";
    default:
      return null;
  }
}

/** 一条消息里连续同类块合成的一段。 */
interface Segment {
  message: Message;
  /** `narration` = 结算轮里被折的那几段叙述（与过程块同理进卡）。 */
  role: "kept" | "process" | "narration";
  /** 它来自可见消息里的哪一条。 */
  sourceIndex: number;
}

/**
 * 把一条消息按「结果 / 过程」切成片段。
 *
 * 相邻同类块合成一段（`process` 段就是展开后的一行）：一段里的工具调用之间
 * 本来就有间距与时间线，拆得更碎只会多出空行。被折的叙述单独成段（`narration`），
 * 既不会并进相邻的工具行，也不影响卡的身份（见 `foldKeyOf`）。渲染层仍按片段消息渲染
 * （`<Message message={…} />` 只认 `blocks`），所以切分不需要给 Message 加参数。
 */
function splitMessage(
  message: Message,
  sourceIndex: number,
  /** 这一轮里算「过程」的压缩块（见 `foldableCompactions`），其余留卡外。 */
  foldCompactions: ReadonlySet<MessageBlock>,
  /** 结算轮：叙述文本按过程折起（**除了** `keepText` 指到的那一段）。 */
  foldNarration: boolean,
  /** 这一轮最后一段非空文本（`message.id + ":" + 块下标`）：唯一留在卡外的叙述。 */
  keepText: string | undefined,
  /**
   * 这一轮还在跑：留卡外的压缩块**先不生成行**（见下面 forEach 里的注释）。
   */
  liveTurn: boolean,
): Segment[] {
  const segments: Segment[] = [];
  let current: {
    role: "kept" | "process" | "narration";
    blocks: MessageBlock[];
    start: number;
  } | null = null;
  const flush = () => {
    if (!current) return;
    segments.push({
      message: {
        ...message,
        id: message.id + ":b" + current.start,
        blocks: current.blocks,
      },
      role: current.role,
      sourceIndex,
    });
    current = null;
  };
  (message.blocks ?? []).forEach((block, index) => {
    // 这一轮还在跑时，**留卡外的压缩块先不占行**：自动压缩发生在两次请求之间，
    // 模型接着往下干，它下一块（思考 / 工具）一到就按形状算过程、被吸进这张卡里。
    // 先露一行「对话已压缩」再收进卡，用户看到的就是「压缩块闪一下就没了」（真机
    // 报障）。而这一轮跑着的时候不会发生手动 `/compact`，所以
    // 布局没定死的这几秒里干脆不显示；落地形态在下面的分岔里定：后面有过程块 ⇒
    // 卡内的一段，直到这一轮结束都没有 ⇒ 结算那一帧自成一行留在卡外。
    if (liveTurn && block.type === "compact" && !foldCompactions.has(block)) {
      return;
    }
    const role = blockRole(
      message,
      block,
      foldNarration && message.id + ":" + index !== keepText,
      foldCompactions.has(block),
    );
    if (role === null) return;
    if (current && current.role === role) {
      current.blocks.push(block);
      return;
    }
    flush();
    current = { role, blocks: [block], start: index };
  });
  flush();
  return segments;
}

/**
 * 末块是一行 error 级收尾提示时，这一轮已经收口。
 *
 * 用户中断（以及报错退出）时 SDK 先把没跑完的块 finalize，再把这一行追加到末条
 * 助手消息尾部（aiManager 的 catch 分支 → `addNoticeBlock`），之后这条消息不会
 * 再长。spec ui/focus-view.md「失败与中断」要求这种提示留在卡外、那一轮按已结束
 * 处理（参考实现也把「非 Claude 自己结束」的收尾算作 turnEnded：桌面端
 * 6.28899.6 cac57de41:53621 的 `!turnEnded`）。
 */
function endsWithErrorNotice(message: Message): boolean {
  const blocks = message.blocks ?? [];
  const last = blocks[blocks.length - 1];
  return last?.type === "notice" && last.level === "error";
}

/** 最后一块还没结束的工具名（文案「正在执行 X」用它）。 */
function openToolName(message: Message): string | undefined {
  let name: string | undefined;
  for (const block of message.blocks ?? []) {
    if (block.type !== "tool") continue;
    if (block.stage === "end") continue;
    if (block.name) name = block.name;
  }
  return name;
}

/**
 * 这一轮开始的时刻（Unix ms）：这一轮第一条助手消息的 `timestamp`。
 *
 * 只给进行态卡头的秒数用（spec ui/focus-view.md 场景 3）。`timestamp` 由 SDK 在
 * 流开始、建这条消息时写入（ISO 8601），切会话重推快照时原样带回来 —— 所以切走
 * 再切回，秒数接着累计而不是从零重来。缺失或解析不出数字时返回 `undefined`
 * （界面上就不显示时长，不显示 0s）。
 */
function turnStartedAt(run: Message[]): number | undefined {
  const timestamp = run[0]?.timestamp;
  if (typeof timestamp !== "string") return undefined;
  const startedAt = Date.parse(timestamp);
  return Number.isNaN(startedAt) ? undefined : startedAt;
}

function countToolBlocks(messages: Message[]): {
  calls: number;
  errors: number;
} {
  let calls = 0;
  let errors = 0;
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      // 已经把文件交到用户手里、或已经把发现清单摆到卡外的那次调用不计入摘要：
      // 它已经独立可见，再数一遍会让卡头的「N 次工具调用」和展开后看到的行数对不上。
      if (block.type !== "tool" || isKeptToolBlock(block)) continue;
      calls++;
      if (block.error || block.success === false) errors++;
    }
  }
  return { calls, errors };
}

function hasReasoningBlock(messages: Message[]): boolean {
  return messages.some((message) =>
    (message.blocks ?? []).some(
      (block) => block.type === "reasoning" && !!block.content?.trim(),
    ),
  );
}

/**
 * 这一轮最后一段非空助手文本（`message.id + ":" + 块下标`）。
 *
 * 结算后它是这一轮**唯一留在卡外**的叙述，其余叙述都按过程折进整轮卡
 * （spec ui/focus-view.md 场景 2）。空白文本不算。
 */
function lastTextKey(messages: Message[]): string | undefined {
  for (let m = messages.length - 1; m >= 0; m--) {
    const blocks = messages[m].blocks ?? [];
    for (let b = blocks.length - 1; b >= 0; b--) {
      const block = blocks[b];
      if (block.type === "text" && block.content?.trim()) {
        return messages[m].id + ":" + b;
      }
    }
  }
  return undefined;
}

/**
 * 这一轮有没有**结算后会留在卡里**的过程块（工具、思考）—— 没有就没什么可折的。
 *
 * 压缩块不算（见 `blockRole` 的 `foldCompaction`），所以「整轮只有压缩块」跟
 * 「整轮只有文本」同一条理由不出卡 —— 折起来一行也没省，还多出一行兜底卡头。
 *
 * 只有叙述的一轮（模型只说话、中间夹了一次成功交付也算）不折叙述：折了会把
 * 一轮纯文本变成「一张只有叙述的空卡」，纯属噪声（spec「边界情况 › 空轮与
 * 单条消息」）。
 */
function hasProcessBlock(messages: Message[]): boolean {
  return messages.some((message) =>
    (message.blocks ?? []).some(
      (block) => blockRole(message, block, false, false) === "process",
    ),
  );
}

/**
 * 这一轮里哪些压缩块算「过程」（进卡），剩下的留卡外自成一行。
 *
 * 判据是「它落地时这一轮后面还有没有过程块（工具、思考）」—— 压缩发生在这一轮
 * 工作之中、模型接着往下干，它就跟这一轮的过程一起折；落在轮尾（空闲时手动
 * `/compact`、或压缩就是这一轮最后一件事）就自成一行，卡头不必为此只剩兜底
 * 「过程」、用户也不用多点一次才看得见「对话已压缩」。
 *
 * 只看这一轮的**形状**、不看 `isStreaming`：卡组成不能在同一轮的最后一帧变，
 * 否则轮中压缩的那一轮会被切成两张卡（卡头计数各半），卡的身份也跟着换锚点、
 * 用户刚点开的卡当场被收回（spec ui/focus-view.md 场景 4）。
 */
function foldableCompactions(messages: Message[]): Set<MessageBlock> {
  const foldable = new Set<MessageBlock>();
  // 从轮尾往前扫：见过过程块，前面的压缩块就是「它后面还有过程块」。
  let processAfter = false;
  for (let m = messages.length - 1; m >= 0; m--) {
    const blocks = messages[m].blocks ?? [];
    for (let b = blocks.length - 1; b >= 0; b--) {
      const block = blocks[b];
      if (block.type === "compact") {
        if (processAfter) foldable.add(block);
        continue;
      }
      if (blockRole(messages[m], block, false, false) === "process") {
        processAfter = true;
      }
    }
  }
  return foldable;
}

/**
 * 一张卡的身份：卡内**第一段过程**的片段 id（被折的叙述跳过）。
 *
 * 跳过叙述是为了让身份跨「进行中 → 结算」不变：进行中的第一张卡从一段过程
 * 开头，结算后它前面多出几段被折的叙述，那段过程还是同一段 ⇒ 用户刚展开的
 * 卡不会被轮结束那一下收回去（spec ui/focus-view.md 场景 4）。整张卡都是被折
 * 的叙述（中间只有一次成功交付、没有工具与思考）时退回首段。
 */
function foldKeyOf(segments: Segment[]): string {
  const anchor =
    segments.find((segment) => segment.role === "process") ?? segments[0];
  return "focus-fold:" + anchor.message.id;
}

/**
 * 卡头的活动量文案。
 *
 * 放在布局层而不是组件里：展开态末尾那行「收起」的 aria-label 也要用它
 * （「收起 12 次工具调用」），同一条文案只能有一个来源。
 *
 * 进行态只有两种文案：在跑具体工具，或者「没有工具在跑」（模型推理、两次工具
 * 之间）的兜底 —— 后者就是桌面端 focus 行的 Thinking… 口径。兜底只有一条，
 * 避免再出一种「进行中…」让同一轮多跳一次文案。两种都不带省略号（2026-12-04
 * 用户点名去掉）：这句是完整文案，不是被截断的一截 —— 省略号会让人以为后面
 * 还有内容没露出来。文案真的被宽度截断时，省略号由 text-overflow 自己出。
 */
export function foldLabel(item: FocusFoldItem): string {
  if (item.live) {
    return item.runningToolName
      ? "正在执行 " + item.runningToolName
      : "正在思考";
  }
  if (item.callCount > 0) return item.callCount + " 次工具调用";
  if (item.hasReasoning) return "思考过程";
  return "过程";
}

/**
 * 把可见消息折叠成布局项。
 *
 * 一条助手消息先按「结果 / 过程」切成片段，轮内相邻的可折片段（过程块、以及
 * 结算轮里被折的叙述）合成一张卡、哪怕跨消息；结果片段各自常驻成行。形态由
 * 「这一轮在不在跑」决定：
 *
 * - **进行中**（spec 场景 3）：叙述全算结果。同一轮有几段文本就最多有几张卡，
 *   卡始终就地排在它两侧的两段文本之间 —— 模型正在写的过渡语当场可见。
 * - **已结束**（spec 场景 2）：除最后一段文本，前面几段叙述也算过程。于是整轮
 *   收成「一张卡 + 末段文本」（交付内容、通知行与落在轮尾的压缩块仍留卡外、
 *   把卡切开）。
 *
 * 不折叠的情况：关闭 focus 视图，以及一轮里既没有任何过程块也没有被折的叙述
 * （只有一段文本），后者不生成卡（没东西可折，卡反而增加噪声）。
 *
 * `isStreaming` 是「这一轮真的在跑」这个**运行时信号**（宿主 `onLoadingChange`
 * 推过来的那一颗），「这一轮收口了没有」只看它：用户按 Esc 中断时 SDK 不会再补
 * 消息（工具块被 finalize 成 end、没有后续答复），纯按形状的判据会让那一轮
 * **永久**当成「还没结束」（#3159 遗留）；反过来，消息形状又会在「末段刚
 * finalize、下一块还在路上」的几毫秒里假装收口，进行中的一整轮会在那一帧塌缩
 * （下面「这一轮是否已经收口」那段注释里有实测窗口）。只有**窗口里最后那一轮**
 * 可能是进行中的：更早的轮后面已经有新一轮的用户消息。
 */
export function buildFocusItems(
  messages: Message[],
  focus: boolean,
  isStreaming: boolean,
  /**
   * 当前展开着的卡（`FocusFoldItem.key`）。展开的卡会把卡里的过程片段拆成独立
   * 的消息行交给虚拟列表，收起态仍是「卡头一行」。
   */
  expandedFolds?: ReadonlySet<string>,
  /**
   * 有值时在最前面插一行说明（转录被截断，「更早的消息无法显示」）。行号在
   * push 时按 `items.length` 现算，所以插在最前面不会让消息坐标错位。
   */
  notice?: string,
  /**
   * 压缩进行中（真实摘要块还没落地）。落在最后那一轮里时折进那一轮最后一张
   * 卡、卡外不多一行；没有可折的卡（空闲时手动 `/compact`、或那一轮只有文本）
   * 时退回列表末尾一行。
   */
  isCompacting?: boolean,
): FocusItems {
  const items: FocusItem[] = [];
  const rowIndexByMessageIndex: number[] = new Array(messages.length).fill(-1);

  if (notice)
    items.push({ kind: "notice", key: "transcript-notice", text: notice });

  /** 记下「片段 → 行」：首行只认第一次。 */
  const recordRow = (messageIndex: number, rowIndex: number) => {
    if (rowIndexByMessageIndex[messageIndex] < 0) {
      rowIndexByMessageIndex[messageIndex] = rowIndex;
    }
  };

  const pushMessage = (
    message: Message,
    messageIndex: number,
    messageTail: boolean,
  ) => {
    recordRow(messageIndex, items.length);
    items.push({
      kind: "message",
      key: message.id,
      message,
      messageIndex,
      messageTail,
    });
  };

  /** 一条片段行：行坐标与「消息尾」标记都在这里统一记。 */
  const pushSegmentRow = (
    segment: Segment,
    messageTail: boolean,
    foldKey?: string,
  ) => {
    recordRow(segment.sourceIndex, items.length);
    items.push({
      kind: "message",
      key: segment.message.id,
      message: segment.message,
      messageIndex: segment.sourceIndex,
      foldKey,
      messageTail,
    });
  };

  /**
   * 压缩进行中、且它落在窗口里最后那一轮里时，临时块折进那一轮的最后一张卡：
   * 收起态卡内内容不渲染（只看见进行态的卡头），展开态才为它生成一行。真实
   * compact 消息落地后由 `foldableCompactions` 重新判定：模型接着干活就并进卡，
   * 落在轮尾则自成一行留在卡外。
   */
  let compactionFoldKey: string | undefined;

  /** 压缩进行中：没有可折的卡时，退回列表末尾一行临时块。 */
  const pushCompaction = () => {
    if (!isCompacting || compactionFoldKey) return;
    items.push({ kind: "compaction", key: "compaction-hint" });
  };

  if (!focus) {
    messages.forEach((message, index) =>
      pushMessage(message, index, index === messages.length - 1),
    );
    pushCompaction();
    return { items, rowIndexByMessageIndex };
  }

  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    if (message.role !== "assistant") {
      pushMessage(message, index, index === messages.length - 1);
      index++;
      continue;
    }
    let runEnd = index;
    while (runEnd < messages.length && messages[runEnd].role === "assistant") {
      runEnd++;
    }
    const startIndex = index;
    const run = messages.slice(startIndex, runEnd);
    index = runEnd;

    // 这一轮是否已经收口：**只认运行时信号**（就是下面那颗 `isStreaming`），
    // 形状只用来**证伪**。「末条活动消息没有未结束的块、也没有工具块」不是
    // 「这一轮结束了」的证据 —— 末尾那段正文 / 思考刚 finalize、下一个工具块还在
    // 路上的那几毫秒里它同样成立（真机实测这个窗口 7ms：思考块 end 与 tool:start
    // 是两条通知），于是进行中的一整轮会在那一帧塌成一张卡、下一帧又整片展开，
    // 用户看到的就是「列表闪一下、像卸载重装」（spec 场景 3：塌缩只由这一轮真的
    // 结束触发，运行时信号说了算）。
    //
    // 唯一能证伪的形状是 error 级收尾提示：失败 / 中断是先 finalize 再追加这条
    // notice，SDK 追完就跳出循环，此后这条消息不会再长 —— 它留在卡外、那一轮按
    // 已结束处理（spec「失败与中断」）。
    const lastMessage = run[run.length - 1];
    const ended = endsWithErrorNotice(lastMessage);
    const isTailRun = runEnd >= messages.length;
    const liveTurn = isTailRun && !ended && isStreaming;

    // **收口了就折叙述**：除这一轮最后一段文本，前面几段与过程块一起进卡，
    // 整轮收成「一张卡 + 末段文本」（spec 场景 2）。进行中不折 —— 模型正在写
    // 的过渡语必须当场看得见（spec 场景 3），所以同一轮一结束会重排一次。
    const foldNarration = !liveTurn && hasProcessBlock(run);
    const keepText = foldNarration ? lastTextKey(run) : undefined;
    // 压缩块算不算过程按这一轮的形状算，不看 `liveTurn`（见 `foldableCompactions`）。
    const foldCompactions = foldableCompactions(run);
    const segments: Segment[] = [];
    run.forEach((runMessage, offset) =>
      segments.push(
        ...splitMessage(
          runMessage,
          startIndex + offset,
          foldCompactions,
          foldNarration,
          keepText,
          liveTurn,
        ),
      ),
    );
    // 整轮都渲染不出东西（上游已滤掉这种消息，这里只兜底）。
    if (segments.length === 0) continue;

    // 轮内相邻的可折片段（过程块 + 被折的叙述）合成一张卡（可以跨消息）；
    // 结果片段各自一段。
    const entries: Array<
      { kind: "kept"; segment: Segment } | { kind: "fold"; segments: Segment[] }
    > = [];
    for (const segment of segments) {
      if (segment.role === "kept") {
        entries.push({ kind: "kept", segment });
        continue;
      }
      const previous = entries[entries.length - 1];
      if (previous && previous.kind === "fold") previous.segments.push(segment);
      else entries.push({ kind: "fold", segments: [segment] });
    }

    // 消息级操作只挂在源消息「最后一个结果片段」上（没有结果片段时退回最后一个
    // 片段）：折叠后它才在卡外看得见，也只出现一次。
    const tailByMessage = new Map<number, Segment>();
    for (const segment of segments) {
      tailByMessage.set(segment.sourceIndex, segment);
    }
    for (const segment of segments) {
      if (segment.role === "kept") {
        tailByMessage.set(segment.sourceIndex, segment);
      }
    }

    // 进行态只属于这一轮最后一张卡；压缩临时块也归它。
    const foldEntries = entries.filter(
      (entry): entry is { kind: "fold"; segments: Segment[] } =>
        entry.kind === "fold",
    );
    const lastFoldKey =
      foldEntries.length > 0
        ? foldKeyOf(foldEntries[foldEntries.length - 1].segments)
        : undefined;
    if (isCompacting && liveTurn && lastFoldKey) {
      compactionFoldKey = lastFoldKey;
    }

    for (const entry of entries) {
      if (entry.kind === "kept") {
        pushSegmentRow(
          entry.segment,
          tailByMessage.get(entry.segment.sourceIndex) === entry.segment,
        );
        continue;
      }
      const foldKey = foldKeyOf(entry.segments);
      const isLastFold = foldKey === lastFoldKey;
      const expanded = expandedFolds?.has(foldKey) === true;
      const folded = entry.segments.map((segment) => segment.message);
      let runningToolName: string | undefined;
      for (let i = folded.length - 1; i >= 0 && !runningToolName; i--) {
        runningToolName = openToolName(folded[i]);
      }
      const { calls, errors } = countToolBlocks(folded);
      const uniqueCovered = [
        ...new Set(entry.segments.map((segment) => segment.sourceIndex)),
      ];
      if (!expanded) {
        // 收起态：卡行占住卡内消息的坐标（reveal 要滚到 / 展开的就是这一行）。
        // 展开态不占 —— 卡内片段行才是要滚到的位置，占了会让 reveal 停在卡头上。
        for (const messageIndex of uniqueCovered) {
          recordRow(messageIndex, items.length);
        }
      }
      const live = isLastFold && liveTurn;
      const foldItem: FocusFoldItem = {
        kind: "fold",
        key: foldKey,
        messages: folded,
        coveredMessageIndexes: uniqueCovered,
        startMessageIndex: uniqueCovered[0],
        endMessageIndex: uniqueCovered[uniqueCovered.length - 1],
        callCount: calls,
        errorCount: errors,
        hasReasoning: hasReasoningBlock(folded),
        live,
        runningToolName,
        liveStartedAt: live ? turnStartedAt(run) : undefined,
      };
      items.push(foldItem);
      if (expanded) {
        // 展开态：卡里的过程片段各自成行，顺序与卡外同序；卡外那半仍留在卡外。
        for (const segment of entry.segments) {
          pushSegmentRow(
            segment,
            tailByMessage.get(segment.sourceIndex) === segment,
            foldKey,
          );
        }
        // 压缩进行中的临时块排在卡内过程之后、卡外片段之前 —— 真实 compact
        // 消息落地时正落在这个位置。收起态不生成这一行（卡内内容不渲染）。
        if (compactionFoldKey === foldKey) {
          items.push({ kind: "compaction", key: "compaction-hint", foldKey });
        }
        // 最后才是这一组在列表里的收尾行：卡内片段都排完了，滚到这里就能收起。
        items.push({
          kind: "foldEnd",
          key: "focus-fold-end:" + foldKey,
          foldKey,
          label: foldLabel(foldItem),
        });
      }
    }
  }

  pushCompaction();

  return { items, rowIndexByMessageIndex };
}
