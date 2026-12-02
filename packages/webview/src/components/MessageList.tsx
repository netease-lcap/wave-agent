import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useImperativeHandle,
  forwardRef,
  useMemo,
  useCallback,
  useState,
} from "react";
import { Message } from "./Message";
import { DelegatedTooltip } from "./DelegatedTooltip";
import { Tooltip } from "./Tooltip";
import { ScrollToBottomArrowIcon } from "./HeaderIcons";
import { isDesktopHost } from "../utils/platform";
import { TranscriptOutline } from "./TranscriptOutline";
import {
  OUTLINE_QUESTION_LIMIT,
  type TranscriptOutlineItem,
} from "../utils/transcriptOutline";
import { EMPTY_TRANSCRIPT_FIND, TranscriptFindBar } from "./TranscriptFindBar";
import type { TranscriptFindState } from "./TranscriptFindBar";
import { streamingTail } from "../utils/streamingText";
import { countTimelineBlocks, rendersNothing } from "../utils/timelineBlocks";
import {
  buildFindRegex,
  clearFindMarks,
  countMessageHits,
  findRanges,
  FIND_HIT_CLASS,
  FIND_HIT_CURRENT_CLASS,
  wrapTextRange,
} from "../utils/transcriptFind";
import {
  buildFocusItems,
  type FocusFoldItem,
  type FocusItem,
} from "../utils/focusItems";
import { FocusFoldRow } from "./FocusFoldRow";
import { TurnChanges, estimateTurnChangesHeight } from "./TurnChanges";
import {
  collectTurnChangesByTail,
  type TurnChange,
} from "../utils/turnChanges";
import { ScrollHoldProvider } from "./ScrollHoldContext";
import { estimateRowHeight } from "../virtual/estimateRowHeight";
import { useVirtualRows } from "../virtual/useVirtualRows";
import { createPortal } from "react-dom";
import type { MessageListProps } from "../types";
import { MESSAGE_PAGE_SIZE } from "wave-agent-sdk/constants";
import type { Message as MessageType } from "wave-agent-sdk/types";
import "../styles/MessageList.css";

// 行坐标的原点：行绝对定位在 `.messages-column` 的 padding box 上，spacer 在流里
// 从 content box 起算，两者的差就是这一列 10px 的 padding。内核对这个偏移一无所
// 知，由这里告诉它（与 CSS 里 `.messages-column { padding: 10px }` 同源）。
const COLUMN_PADDING_PX = 10;
/**
 * 聚焦视图折叠行的卡头高度（估高用，实测由 measureRow 校正）。与
 * `estimateRowHeight` 的 BASE_HEIGHT 同档：一行 22px 文字 + 上下 5px 内边距。
 */
const FOCUS_FOLD_HEAD_HEIGHT_PX = 30;
/**
 * 顶部那条「更早的消息无法显示」说明行的高度（估高用，实测由 measureRow 校正）：
 * 一行 12px 小字 + 上下 8px 内边距。
 */
const TRUNCATED_NOTICE_HEIGHT_PX = 30;
/**
 * 压缩进行中那块临时行的高度（估高用，实测由 measureRow 校正）：一行 14px 标题
 * （行高 21）+ 行顶 10px 内衬。
 */
const COMPACTION_HINT_HEIGHT_PX = 32;

/** 布局项里的消息（折叠行没有单条消息，返回 undefined）。 */
const messageOfItem = (item: FocusItem | undefined) =>
  item && item.kind === "message" ? item.message : undefined;
/**
 * 正文列宽 = 列宽 − 左右内边距（`.messages-column` 的 10px ×2）− 行内正文自己的
 * 横向内边距（共 12px，实测：390px 视口 ⇒ 正文 358px；800px 列 ⇒ 768px）。估算
 * 折行必须按这个宽度算，见 `estimateRowHeight` 的说明。
 */
const TEXT_WIDTH_INSET_PX = 32;

// 滚到离顶这么近就要下一页更早的。留一点余量而不是严格的 0：触摸惯性把
// scrollTop 拉过顶时浏览器会直接 clamp 到 0，那一刻的位移是 0，判定必须能接受
// 「已经在顶部」这个状态本身。`1200` 与参考物同值——它近顶也用这个余量；折叠态
// 一页只有几十 px 高，余量给小了要滚好几屏才触发一次。
const EARLIER_TRIGGER_PX = 1200;

// 已加载的内容撑不满视口时，用户其实已经翻不动了——下方没有东西可看，也就不会
// 再派发滚动事件去要下一页。所以取更早还有第二个触发点：几何判据（spec
// ui/message-rendering-system.md「内容不足一屏 ⇒ 继续往前取（填窗）」）。余量与
// 参考物的 sparse_tail_drain 同档（1200px ≈ 一两屏），留宽一点是因为这一条只在
// 「确实没得看」时成立，多要一页远好过用户对着半屏空白发愣。
const FILL_VIEWPORT_MARGIN_PX = 1200;
// 视口高度量不到时（旁路 pane 未激活，clientHeight / offsetHeight 都是 0）退回
// 条数判据：拿 0 去比「撑满了」会在每个隐藏 pane 上都要一页。
const FILL_VIEWPORT_MIN_ROWS = 10;
// 一次「取更早」要多少条：上翻（用户滚到近顶）一页 `MESSAGE_PAGE_SIZE`，填窗
// （内容撑不满视口）一次要 `800`——两个数都与参考物同值（它上翻 `limit: 200`、
// 首屏补齐一轮 800）。填窗不设「最多连取几页」：判据是「撑满即停」，一页回来还
// 撑不满就接着要，直到没有更早的（参考物的 auto-drain 也是这样链下去）。
const EARLIER_PAGE_SIZE = MESSAGE_PAGE_SIZE;
const FILL_PAGE_SIZE = 800;

// 离内容末尾超过这么远就浮出「回到最新」入口。与参考物（Claude 桌面端的
// jump-to-latest）同档：比「已离开底部」的个位数阈值宽得多——这里问的是「远到
// 需要一个入口了吗」，不是「还要不要跟着新内容走」。
const JUMP_TO_BOTTOM_THRESHOLD_PX = 200;

/**
 * 点击大纲刻度后「高亮钉住」的松开容差。落位之后目标行首次被测量会带来几十 px
 * 的补偿，那不是用户在滚；滚轮/触控一旦把视口挪出这个范围，才认为用户重新接管
 * 了滚动判据（spec `ui/transcript-outline.md` 场景 6）。
 */
const OUTLINE_PIN_TOLERANCE_PX = 24;

/**
 * The text this row contributes to the sticky bar — empty when it cannot be an
 * anchor at all: assistant rows, injected `isMeta` user rows (reminders, rules,
 * hook context) and user rows with no text block (task notifications).
 * computeSticky scrolls up past those to the nearest real question. Every
 * "can this row be the sticky anchor" judgement goes through here — a second
 * copy of this condition IS how the sticky bar disappeared.
 */
const stickyAnchorText = (message: MessageType) => {
  if (message.role !== "user" || message.isMeta) return "";
  return (message.blocks ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.content || "")
    .join(" ")
    .trim();
};

// Count the blocks in an assistant message that Message.tsx wraps in a `.timeline-row`
// (i.e. that carry a timeline dot) so the group can decide whether it has a single
// lone dot (no connecting line) or multiple dots (draw the line). The predicate lives
// in utils/timelineBlocks — Message uses the same one to mark the first/last row.
function timelineDotCount(message: MessageType): number {
  return countTimelineBlocks(message.blocks ?? []);
}

/**
 * 这一行前面那一行是不是「展开卡里的活动行」。
 *
 * 聚焦视图里折叠卡展开后，卡内的活动行各自成行、带 `foldKey`，节点与竖线还在
 * 它们左边（卡外的行不画节点、内衬归零，见 MessageList.css 的「聚焦视图：节点只在
 * 展开的折叠卡里」）。本轮改动条紧跟在卡内活动行下面时，也要跟着让出时间线那一栏，
 * 否则比它上面那行少缩进一截；跟在卡头或卡外轮尾答复下面时仍然贴左（那两者本身
 * 就在最左）。
 */
const followsFoldActivity = (items: FocusItem[], index: number): boolean => {
  const prev = items[index - 1];
  if (!prev) return false;
  if (prev.kind !== "message" && prev.kind !== "compaction") return false;
  return prev.foldKey !== undefined;
};

/** 一轮结束后到下一轮之间的留白（见 `timelineRuns` 的墨迹口径说明）。 */
const AFTER_TURN_GAP = 29;

/**
 * 一条改动条在对话流里的落点。
 *
 * `key` 是**这一轮**的标识（轮首用户消息 id），不是虚拟行的 key：虚拟行只有
 * 一行（当前轮末尾那条），行会随新消息重建、也会滚出视口被卸载，展开态必须
 * 按轮记在列表上；行的 key 见 `items` 里那个固定的 `turn-changes`。
 */
interface TurnChangesBar {
  key: string;
  changes: TurnChange[];
}

export const MessageList = forwardRef<
  {
    scrollToBottom: (behavior?: ScrollBehavior) => void;
    pinToBottom: (behavior?: ScrollBehavior) => void;
    /** 取回一页之后落位（大纲点到还没加载的刻度，spec 场景 17）。 */
    jumpToMessage: (id: string) => void;
  },
  MessageListProps
>(function MessageList(
  {
    messages,
    jumpToBottomHost,
    queuedMessages,
    focusView,
    isStreaming,
    isCompacting,
    compactionStream,
    vscode,
    onRewindToMessage,
    onBackgroundCurrentTask,
    onOpenBackgroundTask,
    hasBackgroundTask,
    workdir,
    onOpenPreview,
    onOpenFile,
    onOpenFileExternal,
    onSendMessage,
    hasEarlier,
    isLoadingEarlier,
    earlierTruncated,
    onLoadEarlier,
    outlineEntries,
    pendingJumpId,
    failedJumpId,
    onJumpToMessage,
    hasLater,
    onReturnToLatest,
    initialFind,
    modNotices,
    onUndoTurnChanges,
    onOpenTurnChangesFile,
    turnChangesRoots,
    showTurnChanges,
  },
  ref,
) {
  // 尾锚定判据用的「上一条尾巴」与「上一个长度」，两者都取**可见列表**（见下面的
  // visibleMessages 与 follow effect 里的注释），初值只在本轮 effect 首跑前有效。
  const prevVisibleLengthRef = useRef(0);
  // 「来了新消息」的判据是**尾巴这条消息 id 变了、且列表没变短**，不是「长度变长了」：
  // 追加、重连补差、rewind 截断、整表替换这几种变化里，只有前一种该把视口钉到底；
  // 只比长度会把「截短后又长回原长」误判成新消息，也会漏掉「长度不变但尾巴换了」。
  const prevTailIdRef = useRef<string | undefined>(undefined);
  const prevQueuedLengthRef = useRef(queuedMessages?.length || 0);
  // True until the first effect run after mount. MessageList only renders once
  // messages exist (empty state shows LoadingLogo/WelcomeView), so the first run
  // IS the initial session load and must force-scroll to the bottom.
  const isFirstEffectRef = useRef(true);
  // 上一页还没回来。父组件也传 `isLoadingEarlier`，但这个 ref 是同步的：滚动事件
  // 一帧里可能连发多次，等到 setState 生效才拦就已经发了两个请求。
  const earlierPendingRef = useRef(false);

  // The most-recent user message that has scrolled above the viewport top; pinned
  // at the top of the list as a context hint (设计稿 2236-3792). `index` is the
  // same candidate the 大纲 uses to highlight its current tick — both read this
  // one value, so the sticky bar and the outline can never point at two
  // different rounds.
  const [stickyMessage, setStickyMessage] = useState<{
    id: string;
    text: string;
    index: number;
  } | null>(null);
  // Mirror of stickyMessage for computeSticky's pre-comparison. computeSticky
  // runs on every messages update (each streaming chunk) and from the scroll
  // handler. Its setStickyMessage is the only setState on the streaming hot
  // path. With a functional updater React only bails out cheaply when the
  // update queue is empty; during high-frequency dual-stream (reasoning + text)
  // chunks pile up while a render is in flight, the queue is never empty, and
  // every computeSticky call schedules an update — counting toward React's
  // nestedPassiveUpdateLimit and eventually firing "Maximum update depth
  // exceeded". Comparing against the ref and skipping the call entirely when
  // the value is unchanged avoids scheduling altogether.
  const stickyRef = useRef<{
    id: string;
    text: string;
    index: number;
  } | null>(null);

  /**
   * 大纲当前项的**滚动判据**结果（spec `ui/transcript-outline.md` 场景 4）：视口内
   * **可见**的最靠上的那条用户消息。它与上面的吸顶候选刻意不同源 —— 吸顶条回答
   * 「这一屏属于哪一轮」（可能是已经滚出屏幕的那条），大纲回答「哪一轮的问题正
   * 出现在你屏幕上」，所以同一时刻两者可以指向不同轮次。屏里一条用户消息都没有
   * 时这里是 null，大纲不亮任何刻度。
   */
  const [outlineActiveId, setOutlineActiveId] = useState<string | null>(null);
  // 与 stickyRef 同理：computeSticky 跑在每次流式 chunk 上，值没变就不调度 setState。
  const outlineActiveRef = useRef<string | null>(null);

  /**
   * 点击刻度后的高亮钉住（场景 6）。点击是「我要看这一轮」的显式意图：落位把目标
   * 放在视口中间之后，上一轮的问题往往仍在视口里，按可见判据算出来的还是上一轮。
   * 这里临时覆盖滚动判据，直到用户再次滚动。`scrollTop` 记的是落位后的实际落点，
   * 用来分辨「这一下滚动是我们自己写的」。
   */
  const [pinnedOutlineId, setPinnedOutlineId] = useState<string | null>(null);
  const pinnedOutlineRef = useRef<{ id: string; scrollTop: number } | null>(
    null,
  );

  // Filter out user messages with isMeta (hidden from the list). Both the
  // sticky computation and the virtualizer index this filtered list.
  //
  // 渲染不出任何节点的消息也在这里滤掉（判据见 utils/timelineBlocks 的
  // rendersNothing）——这里是唯一的入口，一个 filter 同时解决三件事：
  // 不再有空的 `.message` 外壳、不再有占位/占底部间距的虚拟行、时间线 run 的
  // 起止规则自然落在真实消息上（空行既接不到 `--end` 也不会把线截断）。
  //
  // 流式刚开始那一刻就出现这种消息：codechat 网关上的 Claude 思考明文恒为空
  // （只回 signature），第一个 `thinking_delta` 是空串，SDK 于是在真内容到达前
  // 几百毫秒到几秒就先建出一条 `blocks: []` 的助手消息。它拿到真内容后自然
  // 回到列表里。
  const visibleMessages = useMemo(() => {
    const out: MessageType[] = [];
    for (const msg of messages) {
      if (msg.role === "user" && msg.isMeta) continue;
      if (rendersNothing(msg)) continue;
      out.push(msg);
    }
    return out;
  }, [messages]);

  /**
   * 哪些折叠行当前展开着。只活在页面生命周期里：刷新、切会话、切走聚焦视图都
   * 回到「全部收起」（spec ui/focus-view.md 场景 4）。
   */
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    if (!focusView) {
      setExpandedFolds((prev) => (prev.size === 0 ? prev : new Set()));
    }
  }, [focusView]);

  /**
   * 哪些改动条当前展开着，key = 这一轮的标识（`collectTurnChangesByTail` 的
   * `key`）。与上面的 `expandedFolds` 同一套生命周期：只活在页面里，刷新、
   * 切会话回到收起。
   *
   * 它不能放在 `TurnChanges` 组件里：条挂在虚拟行内，行随时会被卸载重建（新的
   * 助手消息插进来、滚出视口再回来），存在组件里的 state 会在用户什么都没做的
   * 时候被清掉 —— 表现就是「手动展开之后，新的消息一进来它又自动合并了」。
   */
  const [expandedTurnChanges, setExpandedTurnChanges] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const setTurnChangesExpanded = useCallback((key: string, next: boolean) => {
    setExpandedTurnChanges((prev) => {
      if (prev.has(key) === next) return prev;
      const updated = new Set(prev);
      if (next) updated.add(key);
      else updated.delete(key);
      return updated;
    });
  }, []);

  /**
   * 聚焦视图：可见消息先过一层布局项（spec ui/focus-view.md）。折叠只改这里 ——
   * 虚拟列表的行、行高、时间线都跟着 items 走，消息本身一个字都不动。
   */
  const focusLayout = useMemo(
    // `isStreaming` 是折叠行进行态的**运行时信号**：只看末条消息形状的话，
    // 中断那一轮（工具块被 finalize 成 end、SDK 不再补消息）会永久停在
    // 「正在思考…」（spec ui/focus-view.md「失败与中断」要求按已结束处理）。
    //
    // 展开的卡要把卡里的活动拆成独立的行，所以布局项也依赖 `expandedFolds`：
    // 一行收起态卡与「卡头 + N 条活动行」是两次不同的布局，不是同一批行上的
    // 渲染差异（见 utils/focusItems 的展开分支）。
    () =>
      buildFocusItems(
        visibleMessages,
        !!focusView,
        !!isStreaming,
        expandedFolds,
        // 转录被截断（宿主说更早那段读不出来）且已经没有可翻的页时，列表顶端插
        // 一行说明。还有 `hasEarlier` 时不插：那说明更早的历史仍能一页页取到。
        earlierTruncated && !hasEarlier
          ? "更早的消息无法显示：这条会话太大，不能完整加载。"
          : undefined,
        // 压缩进行中：末尾多一行临时块。做成布局项（而不是列外的兄弟节点）
        // 才能让行的左内衬、节点、竖线起收、轮间留白、纵向坐标都由虚拟列表
        // 那一套算出来 —— 真实摘要块就地替换它时几何天然重合。
        isCompacting,
      ),
    [
      visibleMessages,
      focusView,
      isStreaming,
      expandedFolds,
      earlierTruncated,
      hasEarlier,
      isCompacting,
    ],
  );
  /**
   * 改动条的两处落点（spec desktop/desktop-session-rail.md「对话流本轮的改动条」）：
   *
   * - **当前轮**固定渲染在列表最后一行（场景 34）。挂在轮尾正文那一行里时，
   *   卡片占住的那段高度不属于任何 `.timeline-row`、没有时间线竖线；本轮后面再
   *   出现一行（「正在压缩对话」的临时块、落地的摘要块）就会被它顶到卡片下方，
   *   竖线在卡片那一截断开。作为独立的一行排在末尾，线从轮尾机身一路接到压缩块，
   *   卡片退到整条时间线的最下面。
   * - **历史轮**挂在自己那一轮最后一条助手消息的虚拟行里（场景 33，见下面的
   *   `turnChangesByRow`），跟着那一轮一起滚。
   *
   * 两拨从**同一次扫描**里分出来：`current` 由 `collectTurnChangesByTail` 判，
   * 各扫一遍的话「哪一轮是当前轮」会变成两份判据、迟早分叉。
   */
  const turnChangesBars = useMemo(() => {
    const byRow = new Map<number, TurnChangesBar>();
    // 改动条只在桌面端存在（spec「仅桌面端」）：插件端 IDE 自带 diff 视图、远控页
    // 看不到 diff，这两端整条不渲染。交一张空表就同时管住渲染、估高与实测行高
    // —— 三处读的都是这张表，不必各自再套一次宿主判断。
    if (!showTurnChanges) return { tail: undefined, byRow };
    const entries = collectTurnChangesByTail(visibleMessages);
    const current = entries.find((entry) => entry.current);
    for (const entry of entries) {
      // 当前轮的条在列表末尾自成一行，其余按轮尾消息的虚拟行号入表。
      if (entry === current) continue;
      // 这一轮最后一条消息的**最后一行**：折叠后一条消息可能被切成多段，
      // 改动条属于这一轮结果的收尾，要挂在轮末而不是某一段的中间。
      const rowIndex = focusLayout.lastRowByMessageIndex[entry.messageIndex];
      if (rowIndex === undefined || rowIndex < 0) continue;
      byRow.set(rowIndex, { key: entry.key, changes: entry.changes });
    }
    // 这一轮**还在生成**时整条不出现（spec「时机」）：条是这一轮的结果汇总，
    // 摆在一个还在长的回合里，每完成一次写文件就多一行、条自身的高度也跟着变，
    // 正在读的内容被它顶来顶去。判据是宿主的运行时信号 `isStreaming`，不按消息
    // 形状推断 —— 用户按 Esc 中断时 SDK 不会再补消息，按形状判会让那一轮永远停在
    // 「没结束」、条再也不出现（#3159 同款坑）。中断 / 出错同样算一轮结束，此时
    // 按这一轮已经成功完成的写调用出条。
    return {
      tail:
        current === undefined || isStreaming
          ? undefined
          : { key: current.key, changes: current.changes },
      byRow,
    };
  }, [visibleMessages, focusLayout, showTurnChanges, isStreaming]);

  const items = useMemo<FocusItem[]>(
    () =>
      turnChangesBars.tail === undefined
        ? focusLayout.items
        : [
            ...focusLayout.items,
            {
              kind: "turn-changes" as const,
              key: "turn-changes",
              expandKey: turnChangesBars.tail.key,
              changes: turnChangesBars.tail.changes,
            },
          ],
    [focusLayout, turnChangesBars.tail],
  );
  const itemsRef = useRef<FocusItem[]>(items);
  itemsRef.current = items;
  const rowIndexByMessageIndexRef = useRef<number[]>(
    focusLayout.rowIndexByMessageIndex,
  );
  rowIndexByMessageIndexRef.current = focusLayout.rowIndexByMessageIndex;

  const keys = useMemo(() => items.map((item) => item.key), [items]);

  /**
   * **历史轮次**的改动条，按行号索引：挂在那一轮最后一条助手消息所在的虚拟行里，
   * 行内挂件跟着那一行走、行高由 measureRow 一起量。收起态的折叠卡把整轮收成
   * 一行：那时这一轮所有消息的行坐标都指向卡头/卡外答复那一行，改动条自然落在
   * 整张卡的末尾。
   */
  const turnChangesByRow = turnChangesBars.byRow;

  /**
   * 正文列的实际宽度。估算必须按它折行——同一个「62 字/行」的常量在手机列上会
   * 把正文估矮一半，在桌面列上又估高一倍，两头都要在行第一次被量到时修正几百 px
   * （实测手机 358px 列：`est 830 → real 1135`）。列宽变了（窗口缩放、面板开合、
   * 横竖屏）估算也得跟着变，否则未挂载那批行会停在上一个列宽的高度上。
   */
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [textWidth, setTextWidth] = useState<number | undefined>(undefined);
  /**
   * 内容列宽度，只给大纲判断「窄到该不该整体隐藏」。与 `textWidth` 是两件事：
   * 那一个是正文折行宽度（量不到就留 undefined，估算用它自己的兜底），这一个
   * 必须**总有个数**——所以 `getBoundingClientRect` 之外用 `offsetWidth` 兜底
   * （列被隐藏/尚未排版时 rect 恒 0，`offsetWidth` 仍给出布局宽度）。
   */
  const [columnWidth, setColumnWidth] = useState(0);
  useLayoutEffect(() => {
    const column = columnRef.current;
    if (!column) return;
    const measure = () => {
      const width =
        Math.round(column.getBoundingClientRect().width) || column.offsetWidth;
      setColumnWidth((prev) => (prev === width ? prev : width));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const column = columnRef.current;
    if (!column || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const width = Math.max(
        0,
        Math.round(column.getBoundingClientRect().width) - TEXT_WIDTH_INSET_PX,
      );
      setTextWidth((prev) => (prev === width ? prev : width));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  // 定义位置必须早于 `useVirtualRows`：行间距 `paddings` 是账本的输入（见下面
  // `pads` 选项），在 hook 调用里求值，晚了就是 TDZ。
  //
  // Per-message timeline run data. A run is a maximal sequence of consecutive
  // assistant messages (the virtualized analogue of the old .assistant-group
  // wrapper). Multi-dot runs draw a continuous vertical line: the run's first
  // row starts it at its first dot, the last row ends it at its last dot;
  // single-dot runs hide the line. paddingBottom is the row's bottom spacing:
  // 0 inside a multi-dot run so the line segments abut (flush), the turn gap
  // after the last row of a turn.
  const timelineRuns = useMemo(() => {
    const classes: string[] = [];
    const paddings: number[] = [];
    // 轮与轮之间的留白按「两段文字的墨迹之间 32」定档（2026-11-27 设计师定档），
    // 不是盒间距，所以两侧要各扣掉自己那段看不见的空隙：
    //   用户消息之后跟的是折叠卡头，卡头自带 4px 内衬 + 2px 行内空隙 → 26；
    //   一轮的最后一行是正文，文字墨迹底比内容盒底高 3 → 29。
    // 轮内的行之间仍是 0，贴着走。
    const AFTER_USER_GAP = 26;
    let runStart = -1;
    let dots = 0;
    const flushRun = (end: number) => {
      if (runStart === -1) return;
      if (dots <= 1) {
        for (let i = runStart; i <= end; i++) {
          // single 的标记只给带 `.timeline-row` 的行：卡头没有那一层，给它也没用；
          // 而展开卡里那唯一一条活动（独立虚拟行）与压缩中的临时块都必须自己拿到
          // 这个 class，才关得掉自己那段两头都空的竖线。
          if (items[i].kind === "message" || items[i].kind === "compaction") {
            classes[i] = "timeline-run--single";
          }
          // 间距仍按整段 run 算（卡头也算一行）：整轮进卡时卡头就是 run 的末行，
          // 少了它这一份，轮间留白会塌成一半。留白跟着 run 的结尾走 —— 压缩进行
          // 中结尾就是临时块那一行，它自带这一份，摘要块落地时位置不动。
          paddings[i] = i === end ? AFTER_TURN_GAP : 0;
        }
      } else {
        classes[runStart] = "timeline-run--start";
        paddings[runStart] = 0;
        classes[end] = "timeline-run--end";
        paddings[end] = AFTER_TURN_GAP;
        for (let i = runStart + 1; i < end; i++) {
          paddings[i] = 0;
        }
        if (runStart === end) {
          classes[runStart] = "timeline-run--start timeline-run--end";
        }
        // 展开卡里，run 的两端与卡的两端并不重合：卡头不算圆点、卡外的轮尾
        // 答复行也不画节点。竖线只能落在**卡内**的真实活动上 ——
        //   · 第一条卡内行前面是卡头：它的 `--first` 命中不到「从节点中心
        //     起笔」，线会从行顶开始、比节点高 18/21px → `--lead`；
        //   · 最后一条卡内行后面是卡外答复（无节点）：线若一路拉到行底就是一条
        //     通向空处的线 → `--tail` 在它身上收口；
        //   · 卡内只有一条活动时，两头都没有可连的对象，整段关掉（同 `--single`
        //     的语义：宁可什么都不画，也不留一段孤立短线）。
        // 普通视图没有卡，卡内行数为 0，三个分支都不触发、行为不变。
        const cardRows: number[] = [];
        for (let i = runStart; i <= end; i++) {
          const item = items[i];
          // 压缩进行中的临时块折进卡里时也算一条卡内活动：它的起笔/收口要跟
          // 卡内消息行同一套规则（见下面 `--lead` / `--tail`）。
          if (
            (item.kind === "message" || item.kind === "compaction") &&
            item.foldKey
          ) {
            cardRows.push(i);
          }
        }
        const addClass = (row: number, name: string) => {
          classes[row] = classes[row] ? classes[row] + " " + name : name;
        };
        if (cardRows.length === 1) {
          addClass(cardRows[0], "timeline-run--single");
        } else if (cardRows.length > 1) {
          const firstCardRow = cardRows[0];
          const lastCardRow = cardRows[cardRows.length - 1];
          if (firstCardRow !== runStart) {
            addClass(firstCardRow, "timeline-run--lead");
          }
          if (lastCardRow !== end) {
            addClass(lastCardRow, "timeline-run--tail");
          }
        }
      }
      runStart = -1;
      dots = 0;
    };
    items.forEach((item, i) => {
      if (item.kind === "notice") {
        // 说明行不是一轮的一部分：既不画节点，也不占轮间留白（留白归它下面那
        // 第一条消息自己）。
        return;
      }
      if (item.kind === "turn-changes") {
        // 本轮改动条是这一轮结果的收尾，不是时间线上的一个节点：它是 run 之后的
        // 独立一行，竖线在上一条消息上收口，轮间留白也移给这一行（卡片贴着正文、
        // 底下的留白交给它），否则卡片左边会拖出一段通向空处的线。
        flushRun(i - 1);
        classes[i] = "";
        if (i > 0) paddings[i - 1] = 0;
        paddings[i] = AFTER_TURN_GAP;
        return;
      }
      if (item.kind === "compaction") {
        // 临时压缩块也是一颗真实的点：竖线因此一路接到它身上，摘要块落地时线
        // 不会突然长出来。它折进卡里时按卡内活动行那套算起收（下面 cardRows），
        // 留在列表末尾时它就是 run 的末行，轮间留白照常落在这一行。
        if (runStart === -1) runStart = i;
        dots += 1;
        return;
      }
      if (item.kind === "fold") {
        // 折叠卡**不**算一个圆点（2026-11-27 设计师定档）：卡头只是这一轮的
        // 目录条，不是一次真实活动，收起态也不画时间线节点。所以一轮若只剩卡
        // 外那条轮尾答复，「点」就只有它一个，run 落到 single、竖线自然不画；
        // 反过来若这里仍记一个点，卡外答复就成了一颗孤点。
        if (runStart === -1) runStart = i;
        return;
      }
      const message = item.message;
      if (message.role === "assistant") {
        if (runStart === -1) runStart = i;
        dots += timelineDotCount(message);
      } else {
        flushRun(i - 1);
        classes[i] = "";
        // 用户消息之后是「换人说话」，留白与轮末同一档（墨迹 32），只是卡头自带
        // 内衬，所以内衬值小 3。
        paddings[i] = AFTER_USER_GAP;
      }
    });
    flushRun(items.length - 1);
    return { classes, paddings };
  }, [items]);

  const estimate = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return 0;
      // 只估**内容**高度：行间距由 `pads` 单独记账（见 `useVirtualRows` 的同名
      // 选项），账本会把两者相加。别在这里再加 `padding-bottom`，否则会和账本
      // 里加回来的那一份重复。
      // 这一行里还挂着本轮改动条时，它的高度也算进来（实测仍由 measureRow
      // 校正，这里只是让未挂载的行估得准一点）。
      const bar = turnChangesByRow.get(index);
      const changesHeight =
        bar === undefined ? 0 : estimateTurnChangesHeight(bar.changes.length);
      if (item.kind === "message") {
        return estimateRowHeight(item.message, { textWidth }) + changesHeight;
      }
      if (item.kind === "notice") return TRUNCATED_NOTICE_HEIGHT_PX;
      if (item.kind === "compaction") return COMPACTION_HINT_HEIGHT_PX;
      // 尾行自身的行顶内衬（CSS 里这一行的 12px）比
      // estimateTurnChangesHeight 计入的 GAP（6px）多 6px：这里按后者估，
      // 差额由 measureRow 的实测校正。
      if (item.kind === "turn-changes") {
        return estimateTurnChangesHeight(item.changes.length);
      }
      // 卡头恒为一行：展开态的活动各自是独立的行，高度由各自的消息估算与实测
      // 负责。把整轮的消息高度加起来当一行的估高，既估不准（工具输出差着数量
      // 级），也让整轮只有一行 —— 虚拟列表没得窗口化。
      return FOCUS_FOLD_HEAD_HEIGHT_PX + changesHeight;
    },
    [items, textWidth, turnChangesByRow],
  );

  /** 行的定位容器，手势期的视觉补偿写在这上面（见 useVirtualRows）。 */
  const canvasRef = useRef<HTMLDivElement | null>(null);

  // 虚拟化内核（自研，见 `src/virtual/`）。它自己管滚动分类、钉底状态与锚点补偿；
  // 这里只管「什么时候该钉/松手」和行内渲染。
  const list = useVirtualRows({
    keys,
    // 估算闭包依赖正文列宽：列宽一变它就是个新闭包，账本里那批「按旧列宽估算」的
    // 未挂载行跟着重算（见 `estimate` 选项的注释）。
    estimate,
    // 行的 `padding-bottom`（时间线行距 / 轮间留白）单独记账：账本只记内容高度，
    // 这个数组负责行间距。做成单独一项是因为收起折叠卡时 **已挂载** 那行的间距
    // 会变（卡头从 run 中间变成 run 末尾），混在盒高里要靠 ResizeObserver 下一帧
    // 才追得上，中间那一帧 spacer 少 29px → 浏览器夹 `scrollTop` 并画出去 →
    // 收起时上下抖一下。拆开之后同一帧就是对的。
    pads: timelineRuns.paddings,
    originOffsetPx: COLUMN_PADDING_PX,
    // 列的 padding 是均匀的 10px：底部那一圈也要算进内容底，否则贴底永远少滚 10px。
    bottomOffsetPx: COLUMN_PADDING_PX,
    canvasRef,
  });
  const {
    containerRef,
    rows,
    totalSize,
    measureRow,
    scrollToEnd,
    scrollToIndex,
    indexAtOffset,
    rowStart,
    visualOffset,
    isPinned,
    pin,
    unpin,
  } = list;

  /**
   * 展开 / 收起一张折叠卡。切换前先解除钉底：这是**就地长高**，不是追加内容，
   * 钉底会把视口一路拉到新底部，被点的卡头直接跳出屏幕（贴底时实测上移 339px）。
   * 松手后虚拟列表按锚点补偿，卡头原地不动、内容往下长。用户再滚到底会自动重新
   * 钉上（见 useVirtualRows 的 scroll 分类）。
   */
  const toggleFold = useCallback(
    (key: string) => {
      unpin();
      setExpandedFolds((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
    },
    [unpin],
  );

  /**
   * 把「消息下标」落成「行下标」并滚到位。目标若在一个折叠行里（搜索命中、大纲
   * 点到被收起来的一轮），先把那行展开 —— 否则点了一下只看到一张收起的卡
   * （spec ui/focus-view.md 场景 8）。
   *
   * 一条消息可以横跨**两行**（轮尾那条：思考进卡、答复留卡外）。那时上面的行坐标
   * 指向卡外的答复行，过程半还收在上一张卡里 —— 命中落在思考上就「跳过去看到
   * 答复、思考仍收着」，等于没定位到。所以过程半所在的卡也一起展开。
   *
   * 展开会改变**行数**（卡头一行 → 卡头 + N 条活动行），当帧算出来的行号下一帧
   * 就失效了：所以「命中落在被折起来的活动里」这条路径只记下目标，等布局项重建
   * 后按新坐标滚（见下面的 useLayoutEffect）。
   */
  const pendingRevealRef = useRef<number | null>(null);

  const revealMessageRow = useCallback(
    (messageIndex: number) => {
      const rowIndex = rowIndexByMessageIndexRef.current[messageIndex];
      if (rowIndex === undefined || rowIndex < 0) return;
      // 命中的消息可能有几段过程被收在**不同的**卡里（文本把过程段隔开）：
      // 覆盖它的卡全展开，否则「跳过去只看到卡头、目标仍然收着」。
      const foldKeys = itemsRef.current
        .filter(
          (item): item is FocusFoldItem =>
            item.kind === "fold" &&
            item.coveredMessageIndexes.includes(messageIndex),
        )
        .map((item) => item.key);
      const rowItem = itemsRef.current[rowIndex];
      if (rowItem?.kind === "fold") foldKeys.push(rowItem.key);
      if (foldKeys.length > 0) {
        pendingRevealRef.current = messageIndex;
        setExpandedFolds((prev) => {
          const missing = foldKeys.filter((key) => !prev.has(key));
          if (missing.length === 0) return prev;
          const next = new Set(prev);
          for (const key of missing) next.add(key);
          return next;
        });
        return;
      }
      scrollToIndex(rowIndex, "center", "auto");
    },
    [scrollToIndex],
  );

  // 展开落位：只有布局项重建、目标消息有了自己的行以后才能滚 —— 按展开前的行号
  // 滚过去只会停在卡头上。
  useLayoutEffect(() => {
    const pending = pendingRevealRef.current;
    if (pending === null) return;
    const rowIndex = rowIndexByMessageIndexRef.current[pending];
    if (rowIndex === undefined) {
      pendingRevealRef.current = null;
      return;
    }
    // 展开后目标的坐标应当已指向卡内片段行；仍指向卡头（目标就在它下一行）
    // 也算有效落点。
    const target = itemsRef.current[rowIndex];
    if (target?.kind !== "message" && target?.kind !== "fold") return;
    pendingRevealRef.current = null;
    scrollToIndex(rowIndex, "center", "auto");
  }, [items, scrollToIndex]);

  // Refs mirroring the current data for stable callbacks (event handlers and
  // the imperative handle must not capture a stale render).
  const visibleMessagesRef = useRef(visibleMessages);
  visibleMessagesRef.current = visibleMessages;

  /** 一行消息的渲染。折叠卡展开时也走这里 —— 卡内不做第二套渲染逻辑。 */
  const renderMessageNode = useCallback(
    (message: MessageType, isLastMessage: boolean) => (
      <Message
        key={message.id}
        message={message}
        vscode={vscode}
        onRewindToMessage={onRewindToMessage}
        onBackgroundCurrentTask={onBackgroundCurrentTask}
        onOpenBackgroundTask={onOpenBackgroundTask}
        hasBackgroundTask={hasBackgroundTask}
        isLastMessage={isLastMessage}
        workdir={workdir}
        onOpenPreview={onOpenPreview}
        onOpenFile={onOpenFile}
        onOpenFileExternal={onOpenFileExternal}
        onSendMessage={onSendMessage}
        modNotices={modNotices}
      />
    ),
    [
      vscode,
      onRewindToMessage,
      onBackgroundCurrentTask,
      onOpenBackgroundTask,
      hasBackgroundTask,
      workdir,
      onOpenPreview,
      onOpenFile,
      onOpenFileExternal,
      onSendMessage,
      modNotices,
    ],
  );

  /**
   * 滚动容器的可视高度，只给大纲算刻度间距与垂直居中位置。内核自己有视口
   * 高度（`viewportHeight` 在 useVirtualRows 里是个局部函数），但它不外露，
   * 而且这里要的是「React 能跟着变化重渲染」的那一份。
   */
  const [listViewportHeight, setListViewportHeight] = useState(0);
  /**
   * 内容列左边缘相对滚动容器的距离 —— 800px 列居中后左侧那片留白。大纲的刻度
   * 就住在这里（对齐 Codex：目录与消息列之间要有间距，不贴着气泡画）；留白不
   * 够时大纲整体不显示，见 `shouldShowOutline`。列宽封顶后列本身不再变宽，所以
   * 必须观察**容器**，只看列是测不出窗口变宽的。
   */
  const [columnInset, setColumnInset] = useState(0);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      // 容器被隐藏（如旁路 pane 未激活）时 clientHeight 恒 0，用 offsetHeight 兜底。
      const height = container.clientHeight || container.offsetHeight;
      setListViewportHeight((prev) => (prev === height ? prev : height));
      const column = columnRef.current;
      // 容器不横向滚动（overflow-x: hidden），rect 之差就是列左侧的留白。
      const inset = column
        ? Math.round(
            column.getBoundingClientRect().left -
              container.getBoundingClientRect().left,
          )
        : 0;
      setColumnInset((prev) => (prev === inset ? prev : inset));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef]);

  // ---- 会话内查找（spec ui/transcript-find.md）------------------------------
  // 计数与跳转走消息数据、高亮画在渲染后的文本节点上，两层分开的理由见
  // `utils/transcriptFind.ts` 的文件头：虚拟列表只挂载可见行，只搜 DOM 会让
  // 「共几个命中」漏掉整段未挂载的历史。
  const [find, setFind] = useState<TranscriptFindState & { open: boolean }>({
    ...EMPTY_TRANSCRIPT_FIND,
    open: false,
  });

  const findRegex = useMemo(
    () =>
      buildFindRegex(find.query, {
        caseSensitive: find.caseSensitive,
        wholeWord: find.wholeWord,
        regex: find.regex,
      }),
    [find.query, find.caseSensitive, find.wholeWord, find.regex],
  );

  // 命中数按消息对象引用缓存：流式每来一个 chunk 都会换掉尾巴那条消息的对象，
  // 其余消息的引用不变，于是长会话每次只重算真正变了的那一条。
  const findHitCacheRef = useRef<{
    regex: RegExp | null;
    counts: WeakMap<MessageType, number>;
  }>({ regex: null, counts: new WeakMap() });

  const findHits = useMemo(() => {
    const regex = findRegex.regex;
    if (!find.open || !regex) return [];
    if (findHitCacheRef.current.regex !== regex) {
      findHitCacheRef.current = { regex, counts: new WeakMap() };
    }
    const counts = findHitCacheRef.current.counts;
    const hits: Array<{ messageId: string; indexInMessage: number }> = [];
    for (const message of visibleMessages) {
      let count = counts.get(message);
      if (count === undefined) {
        count = countMessageHits(message, regex);
        counts.set(message, count);
      }
      for (let i = 0; i < count; i++) {
        hits.push({ messageId: message.id, indexInMessage: i });
      }
    }
    return hits;
  }, [find.open, findRegex, visibleMessages]);

  const findTotal = findHits.length;
  // 1-based 的 `current` 永远夹在有效区间里：命中数会随流式增长/查询变化而变，
  // 越界不作夹取的话，计数会显示成「7/3」。
  const findCurrentIndex =
    findTotal === 0 ? -1 : Math.min(Math.max(find.current, 1), findTotal) - 1;
  const findCurrentHit =
    findCurrentIndex >= 0 ? findHits[findCurrentIndex] : undefined;

  // 已经滚到过哪一处。只有「查询 / 开关 / 当前序号」变了才允许再动视口——命中
  // 列表本身每来一个 chunk 都会重算，拿它当触发条件会在流式期间把读者按在原地。
  const findLocatedRef = useRef("");
  useEffect(() => {
    if (!find.open || !findCurrentHit) {
      findLocatedRef.current = "";
      return;
    }
    const key = [
      find.query,
      find.caseSensitive ? 1 : 0,
      find.wholeWord ? 1 : 0,
      find.regex ? 1 : 0,
      findCurrentIndex,
    ].join("\u0000");
    if (findLocatedRef.current === key) return;
    const index = visibleMessagesRef.current.findIndex(
      (m) => m.id === findCurrentHit.messageId,
    );
    // 找不到就**不记**这个 key：侧栏跳进来的种子可能在消息还没恢复时就先到了，
    // 记下来的话数据到齐后这次落位永远不会补做。
    if (index < 0) return;
    findLocatedRef.current = key;
    // 与点吸顶条同一条路：先松开钉底再落位，否则下一个流式 chunk 立刻把视口
    // 拽回底部，命中还没看清就被搬走。
    unpin();
    revealMessageRow(index);
  }, [
    find.open,
    find.query,
    find.caseSensitive,
    find.wholeWord,
    find.regex,
    findCurrentIndex,
    findCurrentHit,
    revealMessageRow,
    unpin,
  ]);

  /**
   * Paint the marks over whatever rows are mounted right now.
   *
   * No dependency array on purpose: React rebuilds a row's nodes whenever its
   * markdown changes (every streaming chunk), which drops the marks painted on
   * the previous frame — the pass has to re-run after each commit or the
   * highlight flickers off. It is cheap only because it bails out unless the
   * bar is open, and a frame-throttled rAF keeps a burst of chunks to one pass.
   */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handle = requestAnimationFrame(() => {
      clearFindMarks(container);
      const regex = findRegex.regex;
      if (!find.open || !regex) return;
      const current = findCurrentHit;
      container.querySelectorAll<HTMLElement>(".virtual-row").forEach((row) => {
        const text = row.textContent ?? "";
        if (!text) return;
        const isCurrentRow =
          !!current && row.dataset.measuredMessageId === current.messageId;
        findRanges(regex, text).forEach((range, i) => {
          const isCurrent = isCurrentRow && current?.indexInMessage === i;
          wrapTextRange(
            row,
            range.start,
            range.length,
            isCurrent
              ? `${FIND_HIT_CLASS} ${FIND_HIT_CURRENT_CLASS}`
              : FIND_HIT_CLASS,
          );
        });
      });
    });
    return () => cancelAnimationFrame(handle);
  });

  const closeFind = useCallback(() => {
    setFind({ ...EMPTY_TRANSCRIPT_FIND, open: false });
    // 关掉之后焦点回到正文（场景 5）：留在输入框里的话，下一次键盘滚动会被它吃掉。
    containerRef.current?.focus();
  }, [containerRef]);

  const stepFind = useCallback(
    (delta: number) => {
      const total = findHits.length;
      if (total === 0) return;
      setFind((prev) => {
        const base = Math.min(Math.max(prev.current || 1, 1), total);
        const next = ((((base - 1 + delta) % total) + total) % total) + 1;
        return { ...prev, current: next };
      });
    },
    [findHits],
  );

  // `Ctrl/Cmd+F` 打开（场景 1）。焦点可能在任何地方（输入框、消息行、工具行），
  // 所以监听挂在 window 上；文件/预览面板有自己的查找条（spec
  // desktop-file-panel.md），事件源落在那边时这条不接管，否则会同时开两个。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const inAuxPanel =
        target instanceof Element &&
        !!target.closest(
          '[data-testid="preview-pane"], .file-pane-layout, .file-pane-find',
        );
      if (inAuxPanel) return;
      const accel = event.ctrlKey || event.metaKey;
      if (accel && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFind((prev) => ({ ...prev, open: true }));
        return;
      }
      if (event.key === "Escape") {
        setFind((prev) => {
          if (!prev.open) return prev;
          return { ...EMPTY_TRANSCRIPT_FIND, open: false };
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 侧栏「内容命中」跳进来（spec desktop/desktop-sessions.md 场景 6）：把种子变成
  // 一次真正的查找。`nonce` 让连点同一处也能重新落位。消息还没到时 `findHits` 为空、
  // 落位那一步会因为找不到行直接返回且不记 key，等数据到齐后会自己补上。
  const initialFindNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!initialFind) return;
    if (initialFindNonceRef.current === initialFind.nonce) return;
    initialFindNonceRef.current = initialFind.nonce;
    setFind((prev) => ({
      ...prev,
      open: true,
      query: initialFind.query,
      current: initialFind.hitIndex + 1,
    }));
  }, [initialFind]);

  // 上翻的开关与回调也走 ref：滚动 handler 挂在 effect 里、依赖里没有它们，
  // 直接闭包会读到挂载那一刻的值（hasEarlier 要到首屏回包之后才翻真）。
  const hasEarlierRef = useRef(false);
  hasEarlierRef.current = !!hasEarlier;
  const isLoadingEarlierRef = useRef(false);
  isLoadingEarlierRef.current = !!isLoadingEarlier;
  const onLoadEarlierRef = useRef(onLoadEarlier);
  onLoadEarlierRef.current = onLoadEarlier;
  // 「要一页更早的」。滚到顶（用户上翻）与填窗（内容撑不满视口）两个触发点共用
  // 这一个入口，返回是否真的发出了请求（没有更早 / 上一页还在飞 / 锚点缺失都返回
  // false）。判据走 ref 而不是 props：滚动 handler 一帧里可能连发多次事件，等
  // setState 生效再拦就已经发了两个请求。
  const requestEarlierPage = useCallback((limit: number): boolean => {
    const load = onLoadEarlierRef.current;
    const first = visibleMessagesRef.current[0]?.id;
    if (!load || !first) return false;
    if (!hasEarlierRef.current || isLoadingEarlierRef.current) return false;
    if (earlierPendingRef.current) return false;
    earlierPendingRef.current = true;
    load(first, limit);
    return true;
  }, []);
  stickyRef.current = stickyMessage;

  /**
   * 大纲的刻度数据（spec ui/transcript-outline.md）：一条**带文本**的用户消息
   * = 一个刻度。判据复用 `stickyAnchorText`——「哪些消息能当锚点」只允许有这
   * 一份定义，否则吸顶条认它、大纲不认它这种分叉迟早会出现。
   *
   * 刻度覆盖**整条会话**（场景 9）：主体是宿主给的转录索引，已加载的那一份只
   * 用来补两件事——文本（索引里是截断的首段）与该消息在窗口里的下标（有下标
   * 才能直接落位，没有就先取页）。索引之外**多出来的已加载用户消息**（流式期间
   * 比转录早一步落进页面、或索引还没刷新的那几条）追加在末尾：它们一定比索引里
   * 的任何一条都新，位置就是列表尾部（场景 19）。
   *
   * 刻度只带问题、不带助手回答（spec 场景 5）：卡片里只放一条消息的文本，两段
   * 内容在这么小的一块地方只会显得重复。
   */
  const outlineItems = useMemo((): TranscriptOutlineItem[] => {
    const loaded = new Map<string, number>();
    for (let index = 0; index < visibleMessages.length; index++) {
      const message = visibleMessages[index];
      if (message.role !== "user") continue;
      if (!stickyAnchorText(message)) continue;
      loaded.set(message.id, index);
    }
    const items: TranscriptOutlineItem[] = [];
    const seen = new Set<string>();
    for (const entry of outlineEntries ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const index = loaded.get(entry.id);
      const loadedText =
        index === undefined ? "" : stickyAnchorText(visibleMessages[index]);
      items.push({
        id: entry.id,
        ...(index === undefined ? {} : { index }),
        question: (loadedText || entry.text).slice(0, OUTLINE_QUESTION_LIMIT),
      });
    }
    for (const [id, index] of loaded) {
      if (seen.has(id)) continue;
      items.push({
        id,
        index,
        question: stickyAnchorText(visibleMessages[index]).slice(
          0,
          OUTLINE_QUESTION_LIMIT,
        ),
      });
    }
    return items;
  }, [visibleMessages, outlineEntries]);

  /**
   * 大纲的高亮项：点击钉住优先（场景 6），否则用滚动判据（场景 4）。钉住的目标
   * 已经不在刻度列表里（rewind 截断、换会话）时直接回落到滚动判据，不留一个指向
   * 空气的高亮。
   */
  const outlineActive = useMemo(() => {
    if (
      pinnedOutlineId &&
      outlineItems.some((item) => item.id === pinnedOutlineId)
    ) {
      return pinnedOutlineId;
    }
    return outlineActiveId ?? undefined;
  }, [pinnedOutlineId, outlineActiveId, outlineItems]);

  // 换会话（含同一分屏切到另一条会话）时不留上一会话的钉住高亮（场景 12）。
  // 这条重置由父级按会话 key 重挂载整个 MessageList 完成（`#2913` 之后组件不再
  // 持有 `docKey`），所以这里不另写 effect；钉住的目标若因 rewind 被截断，
  // 上面的 `outlineActive` 已经会自己回落到滚动判据。

  const computeSticky = useCallback(() => {
    const container = containerRef.current;
    // setSticky compares against stickyRef (synced from stickyMessage every
    // render) and skips the state update entirely when the computed value is
    // unchanged — see the stickyRef comment. This keeps the sticky computation
    // off React's nested-passive-update accounting on the streaming hot path.
    const setSticky = (
      next: { id: string; text: string; index: number } | null,
    ) => {
      const prev = stickyRef.current;
      const same =
        prev === null
          ? next === null
          : next !== null &&
            prev.id === next.id &&
            prev.text === next.text &&
            prev.index === next.index;
      if (!same) setStickyMessage(next);
    };
    // 大纲的滚动判据同样要去重：它跟着 computeSticky 一起跑在流式热路径上。
    const setOutlineActive = (next: string | null) => {
      if (outlineActiveRef.current === next) return;
      outlineActiveRef.current = next;
      setOutlineActiveId(next);
    };
    if (!container) {
      setSticky(null);
      setOutlineActive(null);
      return;
    }
    // 手势期画布带着视觉偏移，屏幕上真正的视口顶是 `scrollTop - 偏移`；不折算的话
    // 上翻加载更早一页时粘性条会挑到屏幕外几行以外的那条消息。
    const scrollTop = container.scrollTop - visualOffset();
    // The DOM only holds the visible window, so the sticky candidate is
    // derived from the data + the offset table. The candidate is the last user
    // message whose top edge sits above the viewport top, i.e. the last user
    // message at or before the item currently at the top of the viewport (which
    // is itself a candidate only when its top edge is strictly above the fold).
    const at = indexAtOffset(scrollTop);
    const rows = itemsRef.current;

    // ── 大纲的当前项（spec 场景 4）：视口内**可见**的最靠上的用户消息 ──
    // 从「含视口顶那一行」往下扫，碰到的第一条带文本用户消息就是答案：它的顶部
    // 可能已经越过视口顶（那更该算作可见），也可能刚进入视口。扫到某一行的起点
    // 越过视口底就停——后面的行还没露出来。
    // 视口里一条用户消息都没有（正在读某一轮的长回答、大段工具输出）时这里给
    // null，**由下面吸顶条的判据兜底**：那一刻读者读的仍是这一轮的提问，
    // 刻度不该在回答中途失去选中态（1127 设计师评论：「如果AI回复过长，现在
    // 显示到AI讲话的部分选中态就消失了，希望不要消失，不能只有用户讲话的部分
    // 才有选中状态」）。
    const viewportPx = container.clientHeight || container.offsetHeight;
    const bottomEdge = scrollTop + viewportPx;
    // 局部名不叫 outlineActive：那是上面 memo 的名字（钉住 + 滚动判据的合成）。
    let visibleQuestionId: string | null = null;
    if (at >= 0) {
      // 最后一行没有「下一行的起点」可读，用内容底兜底（滚到底时它确实在视口里）。
      const atBottom =
        at + 1 < rows.length ? rowStart(at + 1) : container.scrollHeight;
      if (atBottom > scrollTop) {
        for (let i = at; i < rows.length; i++) {
          if (rowStart(i) >= bottomEdge) break;
          const message = messageOfItem(rows[i]);
          if (!message || message.role !== "user") continue;
          if (message.id && stickyAnchorText(message)) {
            visibleQuestionId = message.id;
            break;
          }
        }
      }
    }

    // ── 吸顶条：滚出视口顶的最近一条用户消息（视口里没有用户消息时，大纲的
    //    当前项也取自这一条，见函数末尾的 setOutlineActive） ──
    let idx = at;
    if (at >= 0 && rowStart(at) >= scrollTop) idx = at - 1;
    let candidate = -1;
    let candidateText = "";
    while (idx >= 0) {
      const message = messageOfItem(rows[idx]);
      if (message?.role === "user") {
        // Skip text-less user messages (task notifications): they cannot
        // render a sticky label, so keep scanning upward for an earlier
        // text-bearing user message instead of clearing the bar.
        const text = stickyAnchorText(message);
        if (text) {
          candidate = idx;
          candidateText = text;
          break;
        }
      }
      idx--;
    }
    const candidateMessage =
      candidate >= 0 ? messageOfItem(rows[candidate]) : undefined;
    if (!candidateMessage?.id) {
      // 会话最顶上（还没有任何用户消息滚到视口顶之上，如首屏）：没有可兜底的那一条，
      // 大纲仍只认「视口里看得见的那一轮」——两者都没有才不标任何刻度。
      setOutlineActive(visibleQuestionId);
      setSticky(null);
      return;
    }
    // 大纲的当前项：优先「视口里看得见的那一轮」，看不到时才退回吸顶这一条。
    // 两者在绝大多数位置是同一条（可见的那条往往就是越顶的那条），分叉只出现在
    // 「可见的用户消息在视口下半部、上面还压着上一轮的尾巴」这种位置。回落在这里
    // 一次算完，而不是另开一条判据 —— 1127 之前这里直接给 null，读者一进长回答
    // 整列刻度就失去选中态，而吸顶条明明还写着那一轮的问题。
    setOutlineActive(visibleQuestionId ?? candidateMessage.id);
    setSticky({
      id: candidateMessage.id,
      text: candidateText,
      index: candidate,
    });
  }, [containerRef, indexAtOffset, rowStart, visualOffset]);

  /**
   * 落在滚动面里的用户消息（给大纲的「在视口内」提色用，spec 场景 14）。
   *
   * 判据是**纯几何**：行区间与滚动面相交即算。它与「当前这一轮是哪个」（场景 4
   * 的判据，只要一条、用来画前景色）是两个粒度：那边回答「读者读到哪一轮了」，
   * 这边回答「屏幕上现在摆着哪几轮」，所以这里给的是一整份集合。走偏移表而不是
   * DOM：虚拟列表只挂了一窗行，DOM 里读不到的行不等于不在视口里。
   */
  const [visibleOutlineIds, setVisibleOutlineIds] = useState<readonly string[]>(
    [],
  );
  const visibleOutlineIdsRef = useRef<readonly string[]>([]);

  const computeVisibleOutlineIds = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    // 手势期画布带视觉偏移，屏幕上真正的视口顶是 `scrollTop - 偏移`（同 computeSticky）。
    const top = container.scrollTop - visualOffset();
    const bottom = top + container.clientHeight;
    const rows = itemsRef.current;
    const ids: string[] = [];
    // 跨在视口顶上的那一行也要算：`indexAtOffset` 给的是「第一个顶边 >= top 的
    // 行」，它的前一行往往正被从中间切开、有一半露在视口里。
    let index = indexAtOffset(top);
    index = index < 0 ? 0 : Math.max(0, index - 1);
    for (let i = index; i < rows.length; i++) {
      const start = rowStart(i);
      // 偏移表是单调的：这一行的顶已经落到视口底之下，后面的都不用看了。
      if (start >= bottom) break;
      const message = messageOfItem(rows[i]);
      if (!message || message.role !== "user") continue;
      // 行底 = 下一行的起点；末行没有下一行，按「延伸到内容末尾」处理。
      const end =
        i + 1 < rows.length ? rowStart(i + 1) : Number.POSITIVE_INFINITY;
      if (end <= top) continue;
      if (!message.id) continue;
      if (!stickyAnchorText(message)) continue;
      ids.push(message.id);
    }
    // 值没变就别 setState：本函数挂在滚动与内容增长两处，逐次新建数组会让
    // 整棵树跟着重渲染（流式期尤其贵）。
    const prev = visibleOutlineIdsRef.current;
    if (prev.length === ids.length && prev.every((id, k) => id === ids[k])) {
      return;
    }
    visibleOutlineIdsRef.current = ids;
    setVisibleOutlineIds(ids);
  }, [containerRef, indexAtOffset, rowStart, visualOffset]);

  // 容器高度（分屏拖动、窗口缩放）也会改变「视口里有哪几条」，而这条路径不派发
  // 滚动事件。
  useEffect(() => {
    computeVisibleOutlineIds();
  }, [computeVisibleOutlineIds, listViewportHeight]);

  const scrollToMessage = useCallback(
    (id: string) => {
      const container = containerRef.current;
      if (!container) return;
      const index = visibleMessagesRef.current.findIndex((m) => m.id === id);
      if (index < 0) {
        // 刻度覆盖整条会话，这一条还在转录里、没进当前窗口（spec 场景 17）：
        // 交给父组件去取「以它为起点的一页」，回包整表替换后再由 jumpToMessage
        // 落位——这里不能静默返回，否则点了一下什么都不会发生。
        onJumpToMessage?.(id);
        return;
      }
      // Clicking the sticky bar is an explicit "I'm leaving the bottom" intent,
      // exactly like scrolling up: opt out of following FIRST — otherwise the
      // streaming bottom-pin fires on the next chunk and yanks the viewport
      // straight back down.
      unpin();
      // Land instantly, not smoothly. A smooth jump is computed once and then
      // walked frame by frame; while it walks, the rows entering the viewport
      // are being measured for the first time and their compensation scrolls
      // back to the recorded bottom, cancelling the jump (measured: the click
      // moved 71px and then snapped back). An instant jump lands in one write,
      // so there is nothing left to cancel.
      revealMessageRow(index);
      // 点击的刻度必须自己变成高亮（spec 场景 6）：落位在视口中间之后，上一轮的
      // 问题往往仍在视口里，按可见判据算出来的还是上一轮 —— 那正是「点了却亮上
      // 一条」。所以这里临时钉住它，直到用户再次滚动（松开判据在 scroll 监听里）。
      // 记下落位后的实际 scrollTop（含被上下界夹取的部分），让那次程序性滚动
      // 不会被当成用户滚动。
      pinnedOutlineRef.current = { id, scrollTop: container.scrollTop };
      setPinnedOutlineId(id);
    },
    [containerRef, revealMessageRow, unpin, onJumpToMessage],
  );

  /**
   * 跟着新内容走到底。这是唯一一处「要不要动视口」的判断，判据只有一个：现在钉着
   * 没有。钉着 = 读者在最底下、想看新东西（首屏、用户刚发消息、已经在底部），于是
   * 追加、流式增长、估算纠正、压缩提示出现全都跟着走；松手了 = 读者正在别处看历
   * 史，谁都不许把他拽回来。
   *
   * `pinFirst` 只给「用户自己发了消息」这一路：它是两条重新钉上的路之一（另一条
   * 是滚回真实底部，由内核的滚动分类认）。
   */
  const followToBottom = useCallback(
    (behavior: ScrollBehavior, pinFirst = false) => {
      // 窗口停在历史里时「列表末尾」不是「会话末尾」（spec 场景 18）：此刻跟着
      // 末尾走只会把读者从刚跳到的位置挤开，而且停在的地方仍是历史。回到最新
      // 只有一条路——底部入口重新取尾页（见 jumpToBottom）。
      if (hasLater) return;
      if (pinFirst) pin();
      if (!isPinned()) return;
      scrollToEnd(behavior);
    },
    [hasLater, isPinned, pin, scrollToEnd],
  );

  /**
   * 「回到最新」入口的显示判据：视口底到内容末尾的距离。取 200px 与参考物
   * （Claude 桌面端的 jump-to-latest）同档——比「已离开底部」的个位数阈值宽得多，
   * 因为这里问的不是「要不要继续跟随」，而是「读者离末尾是不是已经远到需要一个
   * 入口」。离得近就收回，免得这颗按钮在正常阅读时一直晃。
   *
   * 判据只能读几何，不能读钉底状态：钉底在用户一上翻就松手，可内容还在继续长，
   * 「松手了」并不等于「离末尾很远」。
   */
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  // `updateJumpToBottom` runs on every scroll event and every content change;
  // the ref keeps those calls from scheduling a render when nothing changed.
  const showJumpToBottomRef = useRef(false);

  const updateJumpToBottom = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    // 手势期画布带着 `translateY`（见 `visualOffset`）：屏幕上内容底比
    // `scrollHeight - scrollTop` 读出来的低这一截，不补上的话手指刚往上拖一点
    // 就会因为「补偿量还没折算回 scrollTop」而误判成离末尾更近。
    const distance =
      container.scrollHeight -
      (container.scrollTop - visualOffset()) -
      container.clientHeight;
    const next = distance > JUMP_TO_BOTTOM_THRESHOLD_PX;
    if (next === showJumpToBottomRef.current) return;
    showJumpToBottomRef.current = next;
    setShowJumpToBottom(next);
  }, [containerRef, visualOffset]);

  /**
   * 折叠行的展开/收起会大幅改写行高账本：收起这一下能把内容从「高过一屏」压回
   * 「一屏之内」，而这时 `scrollTop` 一动不动（浏览器没有可夹的量），**一个 scroll
   * 事件都不会派发**。只靠 scroll / 内容变化重算的话，上一帧的 true 会一直挂着：
   * 那颗按钮 sticky 在内容列末尾，内容一矮就贴到折叠后的内容上（用户报障：收起时
   * loading 图标被「带」到折叠态里，约一秒后——下一条流式 chunk 顺带重算——才消失）。
   *
   * 所以账本一换（`totalSize` 是行高账本的直接投影）就在**绘制之前**对一次账：
   * 放进 layout 期，等下一帧再改就晚了，那一帧已经把按钮画在错的地方了。内核的
   * 定位效应在同一次提交里先跑（钩子按声明顺序执行），读到的 scrollTop 是它修正后
   * 的值。
   */
  useLayoutEffect(() => {
    updateJumpToBottom();
  }, [totalSize, updateJumpToBottom]);

  const jumpToBottom = useCallback(() => {
    // 窗口停在历史里时这颗按钮的语义从「滚到内容末尾」变成「回到最新一页」
    // （spec 场景 18）：历史窗口的末尾并不等于会话的末尾，滚到底只是走到这一页
    // 的尾巴。重新取尾页交给父组件。
    if (hasLater) {
      onReturnToLatest?.();
      return;
    }
    // 与「用户自己发消息」同一条路：先重新钉上再滚，否则滚到底之前到来的流式
    // chunk 会按旧的松手状态把视口留在原地，用户看到的是「点了一下没反应」。
    followToBottom("smooth", true);
  }, [followToBottom, hasLater, onReturnToLatest]);

  // Expose ONE explicit "bring me to the bottom" request to the parent (host
  // commands: confirmation shown, pane/session bound, after rewind, settings
  // saved). It is a request, not an order — a user who scrolled up to read
  // history must not be yanked down because a dialog appeared somewhere else
  // (spec: 显式置底请求不得覆盖阅读位置). Restoring follow has exactly three
  // ways: the user scrolls back to the real bottom, sends a new message, or
  // answers a confirmation dialog (`pinToBottom` below).
  const pinBottomFrameRef = useRef(0);
  useEffect(() => () => cancelAnimationFrame(pinBottomFrameRef.current), []);

  useImperativeHandle(ref, () => ({
    scrollToBottom: (behavior: ScrollBehavior = "smooth") => {
      followToBottom(behavior);
    },
    /**
     * 取回一页之后落位（spec 场景 17）：父组件整表替换窗口、等渲染提交完再叫
     * 这一下，走的正是点刻度那条路（落位 + 钉住高亮 + 松开跟随）。
     */
    jumpToMessage: (id: string) => {
      scrollToMessage(id);
    },
    /**
     * 用户在确认弹窗里作答（提交回答 / 批准 / 拒绝 / 提供反馈）：视口回到底部并
     * 重新钉上。作答与「自己发新消息」同属用户主动把对话推下去，所以它不受上滚
     * 的阅读位置锁约束（spec ui/message-rendering-system.md 场景 6）——否则答案
     * 落进下方工具块、用户在屏幕上看不到就等于白答。
     *
     * 钉底同步落下（后续流式 chunk 立刻按跟随处理），滚动则推到下一帧：弹窗摘
     * 掉、输入区回来、列表高度恢复都发生在同一个提交里，此刻量到的底还是被弹窗
     * 挤扁的那一版，早滚会短掉弹窗那一截。
     */
    pinToBottom: (behavior: ScrollBehavior = "smooth") => {
      pin();
      cancelAnimationFrame(pinBottomFrameRef.current);
      pinBottomFrameRef.current = requestAnimationFrame(() => {
        scrollToEnd(behavior);
      });
    },
  }));

  // Auto-scroll to bottom when messages change, streaming updates, or subagent messages update
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Initial load scrolls instantly ('auto') — a smooth animation would compute
    // its target once and land short while async content (images, webfonts,
    // mermaid) is still loading. isNewMessage marks messages appended AT THE TAIL:
    // the judgement has to look at the tail's identity, not at the length, because
    // a rewind truncates this list (a shorter list is not "a new message") and a
    // replacement can change the tail without changing the length.
    //
    // The tail is the tail of the VISIBLE list, not of `messages`. Injected meta
    // user messages (task reminder, triggered `.wave/rules` rule, hook
    // additionalContext, changed-files notice, plan mode reminder — `isMeta: true`,
    // appended by the SDK between model requests, hidden from the list) also land
    // at the end of the raw array, and the tail's ROLE is what arms the one reason
    // allowed to lift the opt-out. Reading the raw tail, a mid-turn injection
    // looks exactly like the user having just sent a message: following was
    // re-armed behind an invisible change and the reader in the history was pinned
    // to the bottom — for the rest of the turn, since every later chunk then
    // follows. Judged on the visible list, an injection is not a tail change at
    // all.
    const visibleTail = visibleMessages[visibleMessages.length - 1];
    const isInitialLoad =
      isFirstEffectRef.current && visibleMessages.length > 0;
    isFirstEffectRef.current = false;
    const tailId = visibleTail?.id;
    const isNewMessage =
      (tailId !== prevTailIdRef.current &&
        visibleMessages.length >= prevVisibleLengthRef.current) ||
      (queuedMessages?.length || 0) > prevQueuedLengthRef.current;
    prevVisibleLengthRef.current = visibleMessages.length;
    prevTailIdRef.current = tailId;
    prevQueuedLengthRef.current = queuedMessages?.length || 0;

    followToBottom(
      isStreaming || isInitialLoad ? "auto" : "smooth",
      // 用户自己发的消息是唯一能解除阅读位置锁的一条路。
      !isInitialLoad && isNewMessage && visibleTail?.role === "user",
    );
    computeSticky();
    // 行高从估算变实测、上方补了一页，都会在不派发滚动事件的情况下改变「谁在
    // 视口里」，所以这一份也要在内容变化时对一次账。
    computeVisibleOutlineIds();
    // 内容增长不会派发滚动事件（流式追加、压缩提示出现、行高从估算变实测），
    // 所以「回到最新」入口的显隐必须在这里也读一次几何——只挂 scroll 会让
    // 「读者停在远处、下面又长了一大段」这种情况一直不更新。
    updateJumpToBottom();
  }, [
    messages,
    // Derived from `messages`, listed because the tail judgement now reads the
    // VISIBLE list (see the comment there).
    visibleMessages,
    queuedMessages,
    isStreaming,
    followToBottom,
    computeSticky,
    computeVisibleOutlineIds,
    containerRef,
    updateJumpToBottom,
  ]);

  // Re-pin to the true bottom after async content finishes loading (image
  // decode, webfont reflow, mermaid render). 'load' doesn't bubble, so listen in
  // capture phase; re-pin with 'auto' — a smooth re-pin would miss again.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const repin = () => followToBottom("auto");
    container.addEventListener("load", repin, true);
    document.fonts?.ready
      .then(repin)
      // `repin` 是同步的 scroll 计算，抛出即真空指针/几何异常：接住并记一行，
      // 别让它变成 `fonts.ready` 链上的未处理 rejection。
      .catch((err) => console.error("Fonts re-pin failed:", err));
    return () => container.removeEventListener("load", repin, true);
  }, [followToBottom, containerRef]);

  // The compaction hint mounts below the last message (after the spacer).
  // The list is still pinned there, but the hint's own height arrives after the
  // last row's measurement, so pin once it is on screen.
  useEffect(() => {
    if (!isCompacting) return;
    followToBottom("auto");
  }, [isCompacting, followToBottom]);

  // 滚动：上翻取页与吸顶条都跟着读一次。钉底状态由内核自己判（它才是那个能分清
  // 「这次滚动是我们写的 / 浏览器夹的 / 用户滚的」的地方）。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // 滚到顶就要一页更早的。这一条与「用户意图」无关——程序性滚动也可能把我们带
    // 到顶部（比如整表替换后视口被重新定位），那时只要确实还有更早的内容，把它取
    // 回来就是对的。
    const maybeRequestEarlier = () => {
      if (container.scrollTop > EARLIER_TRIGGER_PX) return;
      requestEarlierPage(EARLIER_PAGE_SIZE);
    };

    // 显隐要读 scrollHeight / clientHeight（一次布局读）。滚动一帧可能派发多次
    // 事件，合并到下一帧只读一次，也别让读数落在这次事件的渲染中途。
    let jumpRaf = 0;
    const handleScroll = () => {
      maybeRequestEarlier();
      // 用户一滚，点击带来的高亮就交还给滚动判据（场景 6）。比较的是落位后的
      // 实际落点：容差吃掉「目标行首次被测量」带来的几十 px 补偿，否则一次点击
      // 会被自己的补偿判成「用户滚了」而立刻丢掉高亮。
      const pin = pinnedOutlineRef.current;
      if (
        pin &&
        Math.abs(container.scrollTop - pin.scrollTop) > OUTLINE_PIN_TOLERANCE_PX
      ) {
        pinnedOutlineRef.current = null;
        setPinnedOutlineId(null);
      }
      computeSticky();
      computeVisibleOutlineIds();
      if (jumpRaf !== 0) return;
      jumpRaf = requestAnimationFrame(() => {
        jumpRaf = 0;
        updateJumpToBottom();
      });
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (jumpRaf !== 0) cancelAnimationFrame(jumpRaf);
    };
  }, [
    computeSticky,
    computeVisibleOutlineIds,
    containerRef,
    requestEarlierPage,
    updateJumpToBottom,
  ]);

  // Does this gesture belong to a region INSIDE the list that scrolls
  // vertically on its own? Tool output, the diff view, reasoning, the write
  // preview and capped user content each carry a max-height + overflow-y (nine
  // rules across Message.css alone): a wheel or drag there is that region's, not
  // a request to leave the bottom. Detected from layout rather than a
  // hand-maintained marker attribute: the containers live in a dozen CSS rules
  // across components, and "actually overflows vertically" is exactly the
  // condition that decides whether the inner region can consume the gesture (a
  // capped-but-short region does not swallow a wheel, so it must not suppress
  // the list's own reading intent either).
  const ownsVerticalScroll = useCallback(
    (target: EventTarget | null): boolean => {
      const container = containerRef.current;
      if (!container) return false;
      let el = target instanceof Element ? target : null;
      while (el && el !== container) {
        if (el.scrollHeight > el.clientHeight + 1) {
          const overflowY = getComputedStyle(el).overflowY;
          if (overflowY === "auto" || overflowY === "scroll") return true;
        }
        el = el.parentElement;
      }
      return false;
    },
    [containerRef],
  );

  // 手势：上滚的意图在**输入事件**上就落锁，不等浏览器合成的 'scroll' 事件——
  // 那个事件在更晚的渲染帧才派发，一帧密集的流式 chunk 会在它之前把视口钉回底
  // 部，意图就丢了（reasoning 流下体感是「我往上滚它一直把我拽回来」）。捏合缩放
  // 也发负 deltaY 的 wheel，但那没有滚动意图，排除 ctrlKey。锁只在这里加：回到
  // 底部的解锁由内核的滚动分类认（只有落到真实底部才算）。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.deltaY >= 0) return;
      if (ownsVerticalScroll(e.target)) return;
      unpin();
    };

    // Touch: a finger moving DOWN drags the content UP (earlier history), the
    // same intent as a wheel with deltaY < 0 — latched at the input event for
    // the same reason, since touch scrolling ships no wheel events.
    let lastTouchY: number | null = null;
    const handleTouchStart = (e: TouchEvent) => {
      lastTouchY = e.touches[0]?.clientY ?? null;
    };
    const handleTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y === undefined) return;
      if (
        lastTouchY !== null &&
        y > lastTouchY &&
        !ownsVerticalScroll(e.target)
      ) {
        unpin();
      }
      lastTouchY = y;
    };

    // Keyboard scroll keys, for the focus holders inside the list (the table
    // scroll wrapper is a roving stop).
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const up = e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home";
      if (!up || ownsVerticalScroll(e.target)) return;
      unpin();
    };

    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("touchstart", handleTouchStart, {
      passive: true,
    });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    container.addEventListener("keydown", handleKeyDown);
    return () => {
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("keydown", handleKeyDown);
    };
  }, [containerRef, ownsVerticalScroll, unpin]);

  // 请求失败 / 回包为空时父组件把 loading 落回 false，那一页就到此为止，别把
  // pending 一直挂住——否则这段历史再也翻不动。只按 `isLoadingEarlier` 的变化重跑：
  // 父组件的 loading 是异步落地的，中间那几帧 props 仍是 false，按渲染期复位会在
  // 那里把锁清掉、当场连发第二页。而它必须排在下面那个填窗 effect **前面** ——
  // 同一个提交里先清锁，连追才能接着要下一页。
  useEffect(() => {
    if (!isLoadingEarlier) earlierPendingRef.current = false;
  }, [isLoadingEarlier]);

  // 填窗：已加载的内容撑不满视口时继续往前取（spec ui/message-rendering-system.md
  // 「内容不足一屏 ⇒ 继续往前取（填窗）」）。三种时刻都会重跑本 effect ——
  // keys 变（消息增减、聚焦视图折叠/展开）、listViewportHeight 变（容器尺寸）、
  // isLoadingEarlier 落回（一页回来了，接着量一次）。链式连追就是这条：
  // 一页接上来 ⇒ keys 变 ⇒ 再判一次，直到撑满或没有更早——没有「最多几页」的
  // 上限：折叠态下一页可能只值几十 px，设了上限就会停在半屏空白上。
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !hasEarlier || isLoadingEarlier || !onLoadEarlier) return;
    // 视口高度量不到时（旁路 pane 未激活）退回条数判据。
    const viewport = container.clientHeight || container.offsetHeight;
    const unfilled =
      viewport > 0
        ? container.scrollHeight - viewport < FILL_VIEWPORT_MARGIN_PX
        : visibleMessagesRef.current.length < FILL_VIEWPORT_MIN_ROWS;
    if (!unfilled) return;
    requestEarlierPage(FILL_PAGE_SIZE);
  }, [
    containerRef,
    hasEarlier,
    isLoadingEarlier,
    keys,
    listViewportHeight,
    onLoadEarlier,
    requestEarlierPage,
  ]);

  return (
    <ScrollHoldProvider value={unpin}>
      <div
        ref={containerRef}
        id="messagesContainer"
        className={`messages-container${isStreaming ? " streaming" : ""} messages-container--virtual`}
        data-testid="messages-container"
        // 聚焦视图下折叠卡以外的助手行不画时间线节点（点只属于卡内那些真实
        // 活动）。把它做成容器上的一个状态位，而不是让 CSS 用 `:has(.focus-fold)`
        // 去猜 —— 插件端 JCEF 的 Chromium 版本不保证支持 `:has()`。
        data-focus-view={focusView ? "true" : undefined}
        // 程序性焦点目标（关闭查找条后把焦点还给正文）：-1 不进入 Tab 序列，
        // 只是让 `focus()` 有落点。
        tabIndex={-1}
      >
        {/* The scroll surface is the whole pane; the capped, centered column
          lives in this inner wrapper (see MessageList.css). Rows resolve
          against it (position: relative), so its offset from the scroll
          surface must stay 0 — the 10px padding is inside it. */}
        {/* 左边缘的刻度大纲（spec ui/transcript-outline.md）。零高度、粘在滚动
          面上，住在内容列左侧的留白里；不是列的子元素（列 overflow-x: clip
          会把越出列的刻度裁掉）。 */}
        <TranscriptOutline
          items={outlineItems}
          activeId={outlineActive}
          visibleIds={visibleOutlineIds}
          pendingId={pendingJumpId}
          failedId={failedJumpId}
          columnWidth={columnWidth}
          columnInset={columnInset}
          viewportHeight={listViewportHeight}
          onJump={scrollToMessage}
        />
        <div className="messages-column" ref={columnRef}>
          {find.open && (
            <TranscriptFindBar
              find={{ ...find, current: findCurrentIndex + 1 }}
              total={findTotal}
              error={findRegex.error}
              onQueryChange={(query) =>
                setFind((prev) => ({ ...prev, query, current: 1 }))
              }
              onStep={stepFind}
              onToggle={(key) =>
                setFind((prev) => ({ ...prev, [key]: !prev[key], current: 1 }))
              }
              onClose={closeFind}
            />
          )}
          {stickyMessage && (
            <div className="sticky-user-wrapper">
              <div className="sticky-user-cap" />
              {/* 吸顶的这条只是「你问的那句话」的替身：截断着显示、点一下滚回它的原位。
                  指针用户看得出能点（`cursor: pointer` + hover 底），但「点了会发生什么」
                  只靠气泡说。文案取动作名，与仓库其余气泡同口径（不写「点击」）。
                  ⚠️ 包裹层是 `inline-flex`（见 `Tooltip.css`），直接套进来会把这张通栏卡
                  收成内容宽度 ⇒ `.sticky-user-message-tip` 撑回 block，几何见 MessageList.css。 */}
              <Tooltip
                text="跳转到这条消息"
                position="bottom"
                className="sticky-user-message-tip"
              >
                <div
                  className="sticky-user-message"
                  data-testid="sticky-user-message"
                  onClick={() => scrollToMessage(stickyMessage.id)}
                >
                  <div className="sticky-user-content">
                    {stickyMessage.text}
                  </div>
                </div>
              </Tooltip>
              <div className="sticky-user-scrim" />
            </div>
          )}
          <>
            {/* In-flow spacer carrying the virtualized total height. It must keep
              its space in the flex column (flex-shrink: 0). */}
            <div
              className="virtual-spacer"
              style={{ height: totalSize }}
              aria-hidden="true"
            />
            {/* 行的定位容器。绝对定位、铺满列的 padding box ⇒ 行坐标与直接挂在
              列上完全一致；手势期内核在这个节点上写 translateY 顶替 scrollTop
              补偿（见 useVirtualRows 的 commitVisualOffset）。它盖在粘性条之上，
              所以只让行自己收事件（.virtual-canvas / .virtual-row 的
              pointer-events）。 */}
            <div className="virtual-canvas" ref={canvasRef}>
              {rows.map((row) => {
                const item: FocusItem | undefined = items[row.index];
                const runClass = timelineRuns.classes[row.index];
                const rowChanges = turnChangesByRow.get(row.index);
                return (
                  <div
                    key={row.key}
                    data-index={row.index}
                    data-virtual-key={row.key}
                    // 展开的折叠卡里的活动行：CSS 靠它区分「卡内行」与「卡外行」
                    // （卡外行在聚焦视图下不画时间线节点，卡内行与普通视图同款）。
                    data-in-fold={
                      item?.kind === "message" || item?.kind === "compaction"
                        ? item.foldKey
                        : undefined
                    }
                    data-measured-message-id={
                      item?.kind === "message" ? item.message.id : undefined
                    }
                    ref={measureRow}
                    className={`virtual-row${runClass ? ` ${runClass}` : ""}`}
                    style={{
                      top: row.start,
                      paddingBottom: timelineRuns.paddings[row.index],
                    }}
                  >
                    {item?.kind === "notice" ? (
                      <div
                        className="transcript-notice"
                        data-testid="transcript-notice"
                      >
                        {item.text}
                      </div>
                    ) : item?.kind === "compaction" ? (
                      // 压缩进行中：与思考块「生成中」同款的临时块（圆点 + 标题 +
                      // 流式尾部，不可点、不可展开），不依赖 isStreaming —— 自动压缩
                      // 发生在两轮之间。真实摘要块追加进列表时它立刻让位（ChatApp 把
                      // isCompacting 收窄成「还没落地」），两行不并存。
                      //
                      // 它是列表里的一行：左内衬、gutter 里的节点、竖线的起收、轮间
                      // 留白、纵向坐标都由虚拟列表那一套算出来，所以真实摘要块就地替换
                      // 它时几何天然重合。容器上的 [data-compaction-hint] 是给「单行 run
                      // 不画竖线」那条按 [data-message-id] 写的选择器认的。
                      <div
                        className="compaction-hint"
                        data-compaction-hint=""
                        data-testid="compaction-hint"
                      >
                        <div className="timeline-row timeline-row--last timeline-row--running">
                          <div className="reasoning-block compact-block">
                            <div className="reasoning-header reasoning-header--static">
                              <span className="reasoning-dot compact-dot" />
                              <span className="reasoning-title">
                                正在压缩对话
                              </span>
                              {compactionStream && (
                                <span
                                  className="reasoning-tail"
                                  data-testid="compaction-hint-tail"
                                >
                                  {streamingTail(compactionStream)}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    ) : item?.kind === "turn-changes" ? (
                      // 本轮的改动条：列表最后一行，排在「正在压缩对话」这类
                      // 属于轮后、但不属于该轮正文的进行态行之下（spec 场景 34）。
                      // 行顶留白写在这一行上 —— 行高按 border box 量，卡片的
                      // margin 不计入账本。
                      <div
                        className="turn-changes-tail"
                        data-testid="turn-changes-tail"
                        data-fold-indent={
                          followsFoldActivity(items, row.index) ? "" : undefined
                        }
                      >
                        <TurnChanges
                          changes={item.changes}
                          expanded={expandedTurnChanges.has(item.expandKey)}
                          onToggleExpanded={(next) =>
                            setTurnChangesExpanded(item.expandKey, next)
                          }
                          onOpenFile={onOpenTurnChangesFile ?? onOpenFile}
                          onUndo={onUndoTurnChanges}
                          roots={turnChangesRoots}
                        />
                      </div>
                    ) : item?.kind === "fold" ? (
                      <FocusFoldRow
                        item={item}
                        expanded={expandedFolds.has(item.key)}
                        onToggle={() => toggleFold(item.key)}
                      />
                    ) : item?.kind === "message" ? (
                      // 折叠把一条消息切成多段后，「转后台」这类消息级操作只挂在
                      // 消息尾那段上（focusItems 的 messageTail），否则同一条消息
                      // 会出现几颗同样的按钮。
                      renderMessageNode(item.message, item.messageTail === true)
                    ) : null}
                    {/* 本轮的改动条：挂在最后一条助手消息下面（收起态的折叠卡
                        则挂在整张卡末尾），随这一行走、跟着滚，不是吸在输入框
                        上方的常驻条。 */}
                    {rowChanges && (
                      <TurnChanges
                        changes={rowChanges.changes}
                        expanded={expandedTurnChanges.has(rowChanges.key)}
                        onToggleExpanded={(next) =>
                          setTurnChangesExpanded(rowChanges.key, next)
                        }
                        // 桌面端打开差异面板并聚焦这个文件，其余宿主打开文件
                        //（spec desktop/desktop-session-rail.md 场景 30）。
                        onOpenFile={onOpenTurnChangesFile ?? onOpenFile}
                        onUndo={onUndoTurnChanges}
                        roots={turnChangesRoots}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </>
        </div>
        {/* 「回到最新」入口（spec: 离开底部时的「回到最新」入口）。它不属于消息
          流：位置只跟「输入框上方」这一条有关，所以不参与本文列的布局 —— 用
          portal 渲染到 `jumpToBottomHost`（ChatApp 里紧贴输入区上沿的零高度锚点
          `.jump-to-bottom-anchor`），由 CSS 的 `bottom: 100%` 贴在它上沿（参考
          实现同款：那边是 `absolute bottom-full` 挂在 composer 容器里）。待在滚动
          内容里时它的位置随内容高度走 —— 聚焦视图收起一轮折叠卡，内容一矮它就落
          到折叠卡上，随后才淡出，用户看到的就是那半秒残影。零高度，出现/收回都
          不挪任何一行。 */}
        {jumpToBottomHost &&
          createPortal(
            <div
              className="jump-to-bottom-layer"
              data-visible={showJumpToBottom}
              data-testid="jump-to-bottom-layer"
            >
              <div className="jump-to-bottom-fade" aria-hidden="true" />
              <button
                type="button"
                className="jump-to-bottom-button"
                data-testid="jump-to-bottom"
                aria-label="回到最新"
                title="回到最新"
                // 收回时既不接点击也不占 Tab 序列，但节点留着做淡出（display: none
                // 会把过渡吃掉）。
                aria-hidden={!showJumpToBottom}
                tabIndex={showJumpToBottom ? 0 : -1}
                // 流式中（AI 还在输出）箭头让位给三个点的 loading；取值交给 CSS。
                data-streaming={isStreaming ? "true" : "false"}
                // 窗口停在历史里时这颗按钮是「回到最新**一页**」——外观与位置不变，
                // 语义换成重新取尾页（spec 场景 18）。
                data-historical={hasLater ? "true" : "false"}
                onClick={jumpToBottom}
              >
                {/* 桌面端用与 composer 发送箭头同几何的下箭头（设计师 2026-11-10：
                「图标的大小粗细可以参考」`svg.ai-send-icon`）；插件端保留原
                codicon 字形，与本轮其它改动一样不动宿主端。

                流式中（`data-streaming="true"`）额外挂一层三点：这一轮还在输出，
                按钮只是「等它说完」的指示；鼠标悬停（或键盘聚焦）才切回下箭头，
                把「点了会回到最新」这个动作露出来（设计师 2026-11-10：「箭头显示
                为三个点的 loading 动效，鼠标 hover 上去变成箭头」）。三点只在这个
                桌面分支里渲染，插件端仍是上面那颗 codicon，DOM 与样式都不受影响。 */}
                {isDesktopHost() ? (
                  <>
                    <span className="jump-to-bottom-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <ScrollToBottomArrowIcon />
                  </>
                ) : (
                  <span
                    className="codicon codicon-arrow-down"
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>,
            jumpToBottomHost,
          )}
        {/* 正文里 `dangerouslySetInnerHTML` 生成的那几颗图标按钮（代码块右上角
          「复制代码」）挂不上 React 的 `<Tooltip>`，提示走这份委托版；它自己
          portal 到 body，放在列表根节点下只为「一个聊天窗一份」。 */}
        <DelegatedTooltip />
      </div>
    </ScrollHoldProvider>
  );
});
