import React, {
  useState,
  useEffect,
  useCallback,
  useRef,
  useImperativeHandle,
  forwardRef,
  useMemo,
  KeyboardEvent,
  RefObject,
} from "react";
import { convertToMarkdown, serializeInputDraft } from "../utils/messageUtils";
import type { MenuAnchorRect } from "../utils/anchoredMenu";
import { viewportSize } from "../utils/viewport";
import { renderDraftContent } from "../utils/inputDraft";
import { clearDraftImages, draftImageScopeKey } from "../utils/draftImageStore";
import {
  assembleIdeContextBlocks,
  buildIdeContextSuggestions,
  findIdeContextMentions,
  ideContextMarker,
  ideContextProviderInfo,
} from "../utils/ideContext";
import type {
  IdeContextProvider,
  IdeContextResult,
  ModPromptFillMode,
} from "wave-webview-fixtures";
import { MOD_PROMPT_HINT_DEBOUNCE_MS } from "wave-agent-sdk/types";
import { validateImageFile } from "../utils/imageValidation";
import { useRovingMenu } from "../utils/useRovingMenu";
import { isDesktopHost, isRemotePageHost } from "../utils/platform";
import { useHostMessage } from "../utils/useHostMessage";
import { ContextTag } from "./ContextTag";
import { Tooltip } from "./Tooltip";
import ReactDOM from "react-dom/client";
import { flushSync } from "react-dom";
import type {
  MessageInputProps,
  FileItem,
  SlashCommand,
  AttachedImage,
  PermissionMode,
} from "../types";
import { FileSuggestionDropdown } from "./FileSuggestionDropdown";
import { SlashCommandsPopup, orderSlashCommands } from "./SlashCommandsPopup";
import { HistorySearchPopup } from "./HistorySearchPopup";
import { ModelPicker } from "./ModelPicker";
import {
  PlusIcon,
  SlashBoxIcon,
  DesktopComposerPlusIcon,
  DesktopComposerSlashIcon,
  SendArrowIcon,
  PermCaretIcon,
  PermModeAskIcon,
  PermModeAcceptIcon,
  PermModeBypassIcon,
  PermModePlanIcon,
} from "./HeaderIcons";
import "../styles/MessageInput.css";

/** 发送时取 IDE 上下文的等待上限：超时按「不可用」写一行说明并照常发送。 */
const IDE_CONTEXT_TIMEOUT_MS = 3000;
import "../styles/HistorySearchPopup.css";

// Compress-context props. MessageInputProps lives in ../types (host
// wires these in ChatApp); extending it here keeps the change inside the
// two-file edit boundary. All added fields are optional, so existing callers
// keep type-checking unchanged.
interface MessageInputPropsWithCompress extends MessageInputProps {
  /** Host-reported context usage percentage (0-100). Undefined = unknown. */
  contextUsage?: number;
  /** Show the context-usage indicator (hidden on the welcome composer). */
  showContextUsage?: boolean;
  /** 点用量环 → 打开 `/context` 浮层（spec commands/context-command.md 场景 1）。 */
  onOpenContextPanel?: () => void;
  /** 浮层当前是否开着：只用于环的 `aria-expanded`。 */
  contextPanelOpen?: boolean;
  /** 环自身元素的 ref：ChatApp 拿它取锚点矩形，也靠它豁免「点外部关闭」
   *  —— 否则点环会先被 mousedown 关掉、再被 click 打开，闪一下还重取一次数。 */
  contextRingRef?: RefObject<HTMLButtonElement>;
  /**
   * 要摆进输入框的建议（`prompt.suggest`，spec ecosystem/plugin-mods.md
   * 「输入框里的建议与焦点」）：暗字显示、按 Tab 采纳。
   *
   * 摆不摆由 ChatApp 判（草稿是否为空、是否有一轮在跑），这里是纯展示。
   * `requestId` 用于回复执时对上号。
   */
  modSuggestion?: { requestId: string; text: string } | null;
  /** 建议被采纳或作废之后回一手：ChatApp 拿它清掉 `modSuggestion`。 */
  onModSuggestionDismiss?: () => void;
  /**
   * 回滚回填的一次性图片字节表（spec `commands/rewind-command.md` 场景 10）。
   *
   * `content` 是被回滚那条用户消息的正文——它也正是宿主/receipt 随后要回填的
   * 那份草稿，只有两者逐字相同时才把 `images` 按 `[imageN]` 的位置用上，避免
   * 把字节错挂到别的草稿上。取不到字节（远控页图片被清空、块里只有文件路径、
   * 锚点不在已加载的那一页）时 ChatApp 给 `null`，这里就什么都不变。
   */
  rewindDraft?: {
    content: string;
    images: ReadonlyArray<string | undefined>;
  } | null;
}

interface AtMentionState {
  isActive: boolean;
  filterText: string;
  startPos: number;
  endPos: number;
}

interface SlashCommandState {
  isActive: boolean;
  filterText: string;
  startPos: number;
  endPos: number;
}

// Map a character offset within the flattened text of `container` back to a
// {textNode, offset} position in the DOM. The slash-command detection tracks
// positions in the flattened text (pre-caret Range.toString()), but insertion
// needs a concrete text node + offset to build a Range around.
function findTextOffset(
  container: Node,
  offset: number,
): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let acc = 0;
  let textNode = walker.nextNode() as Text | null;
  while (textNode) {
    const len = textNode.textContent?.length ?? 0;
    if (acc + len >= offset) {
      return { node: textNode, offset: offset - acc };
    }
    acc += len;
    textNode = walker.nextNode() as Text | null;
  }
  return null;
}

// 一段纯文本拆成 contenteditable 的子节点：换行只能是 `<br>`，否则
// `innerText` 与草稿序列化都会把它读成空格。三条「整份替换草稿」的路径
// （设置页 `loadDraft`、`$.prompt.fill` 的 replace、插件改写）共用这份。
function plainTextNodes(source: string): Node[] {
  const nodes: Node[] = [];
  source.split("\n").forEach((line, i) => {
    if (i > 0) nodes.push(document.createElement("br"));
    if (line.length > 0) nodes.push(document.createTextNode(line));
  });
  return nodes;
}

/**
 * 输入框「可见内容是空的」判据 —— 决定灰字占位（`data-placeholder`）出不出现。
 *
 * **不能只看 `:empty`**：contenteditable 在清空、换行、宿主回填草稿之后经常留下
 * 空壳节点（`<br>`、空 `<div>`、空 `<span>`），或者干脆只剩一个看不见的字符
 * （`\u200b` 零宽空格、软连字符 —— 从别的应用复制文本时常见）。
 * 这两种情况下 `:empty` 为假、`trim()` 也不为空，占位从此再也不出现（缺陷：
 * 输入文字后手动清空，占位文案不再显示）。
 *
 * 所以判据只问「有没有可见文本」，且任何引用标签 / 图片都算内容（标签在时不该
 * 显示占位）。结果由 `data-empty` 承载（见组件的 MutationObserver）。
 */
const COMPOSER_CONTENT_SELECTOR = ".context-tag-container, img";
const INVISIBLE_ONLY_TEXT =
  /^[\s\u00ad\u180e\u200b-\u200f\u2060-\u2064\ufeff]*$/;
function isComposerVisuallyEmpty(el: HTMLElement): boolean {
  if (el.querySelector(COMPOSER_CONTENT_SELECTOR)) return false;
  return INVISIBLE_ONLY_TEXT.test(el.textContent ?? "");
}

// Map a {node, offset} position inside `container` back to a flat character
// offset in the container's text — the inverse of findTextOffset. Used to
// remember the caret across blur so async insertions (upload success,
// selection tag) can restore the position the browser lost on focus().
function textOffsetOf(container: Node, node: Node, offset: number): number {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let acc = 0;
  let textNode = walker.nextNode() as Text | null;
  while (textNode) {
    if (textNode === node) return acc + offset;
    acc += textNode.textContent?.length ?? 0;
    textNode = walker.nextNode() as Text | null;
  }
  return acc;
}

// Permission mode options rendered in the custom dropdown. A custom dropdown is used
// instead of a native <select> so the option list can be forced to expand upward
// (bottom:100%): the native <select> popup expands downward by default and gets
// clipped at the bottom of the webview viewport in JCEF.
const PERMISSION_MODES: { value: PermissionMode; label: string }[] = [
  { value: "default", label: "修改前询问" },
  { value: "acceptEdits", label: "自动接受修改" },
  { value: "plan", label: "计划模式" },
  { value: "bypassPermissions", label: "跳过权限确认" },
];
export const permissionModeLabel = (m?: PermissionMode): string =>
  PERMISSION_MODES.find((x) => x.value === m)?.label ?? "修改前询问";

const permissionModeIcon = (m?: PermissionMode): React.ReactNode => {
  switch (m) {
    case "acceptEdits":
      return <PermModeAcceptIcon className="permission-mode-icon" />;
    case "bypassPermissions":
      return <PermModeBypassIcon className="permission-mode-icon" />;
    case "plan":
      return <PermModePlanIcon className="permission-mode-icon" />;
    default:
      return <PermModeAskIcon className="permission-mode-icon" />;
  }
};

/**
 * 一次拖放的内容：要上传的文件，加上拖进来的文件夹名。
 *
 * 文件夹只带名字 —— 这一端不支持拖入文件夹（spec desktop-file-panel.md 场景 8），
 * 不读它的内容，也不上传它。`folders` 非空时要给用户一条提示。
 */
export interface DroppedSelection {
  files: FileList | File[];
  folders: string[];
}

export interface MessageInputHandle {
  focus: () => void;
  triggerShortcut: (name: string) => void;
  appendText: (text: string) => void;
  loadQueuedEditContent: (text: string) => void;
  /** Replace the whole input with a plain-text draft (no queued-edit chip) and
   *  focus it. Used to prefill AI-dialog prompts from the settings page
   *  (新建/编辑 技能/子代理/钩子/MCP). */
  loadDraft: (text: string) => void;
  /** Upload a dropped file selection to the host, tagging this pane so the
   *  uploadSuccess reply routes back only to this input. */
  uploadFiles: (selection: DroppedSelection) => void;
  /**
   * Put a plain-text draft into the input without sending it, and report whether
   * it landed (`$.prompt.fill`, spec ecosystem/plugin-mods.md「把草稿填进输入框」).
   *
   * `false` when the input is not mounted — the caller then has to answer the
   * mod `{ isFilled: false }` instead of leaving it to time out.
   */
  fillDraft: (request: { text: string; mode: ModPromptFillMode }) => boolean;
  /**
   * 用量环在视口里的矩形，用作 `/context` 浮层的锚点（spec
   * commands/context-command.md 场景 1/2）。环没渲染（新会话首轮之前宿主还没
   * 推送用量）时回退到整条底栏 —— 浮层照旧在输入框上方打开，不飘到视口角落。
   */
  getContextAnchorRect: () => MenuAnchorRect | null;
  /**
   * What is in the box right now, plus the caret offset in UTF-16 units
   * (`$.prompt.read`, spec ecosystem/plugin-mods.md「输入框里现在有什么」).
   *
   * `null` when the input is not mounted — the caller answers the mod an empty
   * draft instead of leaving it to time out.
   */
  readDraft: () => { text: string; cursor: number } | null;
  /**
   * 插件改写的结果（`prompt.edit`，spec「输入框里的建议与焦点」）：把输入框换成
   * 钩子给出的那份草稿。
   *
   * 只认**最后一次**编辑的回执（`requestId` 对不上就丢，用户可能已经接着打了
   * 好几个字）；`text` 与当前内容一致时什么都不做 —— 「没人改写」不该触发一次
   * 无谓的 DOM 重建（那会吃掉用户的选区）。
   */
  applyPromptEdit: (request: {
    requestId: string;
    text: string;
    cursor: number;
  }) => boolean;
}

/** 只按修饰键时不该算作「一次编辑的触发键」。 */
const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Process",
]);

/** 选区变化（@ 提及、斜杠命令下拉）的防抖：用户停下不光标了才去问宿主。 */
export const SELECTION_CHANGE_DEBOUNCE_MS = 200;
/** 输入草稿上报宿主的防抖。 */
export const INPUT_DRAFT_DEBOUNCE_MS = 150;

export const MessageInput = forwardRef<
  MessageInputHandle,
  MessageInputPropsWithCompress
>((props, ref) => {
  const {
    onSendMessage,
    isStreaming,
    onAbortMessage,
    onSubmitQueuedEdit,
    editingQueuedId,
    onCancelQueuedEdit,
    shouldClearInput,
    onInputCleared,
    vscode,
    inputContent,
    sessionId,
    permissionMode,
    initialAttachedImages,
    workdirSelector,
    rewindPopup,
    models,
    currentModel,
    onSelectModel,
    btwPopup,
    disabled,
    placeholder,
    paneId,
    contextUsage,
    showContextUsage,
    onOpenContextPanel,
    contextPanelOpen,
    contextRingRef,
    modSuggestion,
    onModSuggestionDismiss,
    rewindDraft,
    modHint,
    onRequestModHint,
  } = props;
  const [message, setMessage] = useState("");

  // 刚从弹窗里插进输入框的那条命令与它的参数提示。关弹窗时 `slashCommands` 会被
  // 清空（那是按 `filterText` 过滤后的子集，不该留着），所以插入路径单独记一份，
  // 免得提示跟着清单一起消失。
  const [commandArgumentHint, setCommandArgumentHint] = useState<{
    command: string;
    hint: string;
  } | null>(null);

  // 草稿图片按会话存（新对话按 pane），与宿主给 `inputDrafts` 分键的口径一致。
  const draftScopeKey = useMemo(
    () => draftImageScopeKey(sessionId, paneId),
    [sessionId, paneId],
  );

  // 插件在输入框那行给出的提示（`PromptHint` 站点，spec「`PromptHint`：输入框
  // 那行提示」）：只有「有没有草稿」「在不在跑」两个布尔，变了才按
  // `MOD_PROMPT_HINT_DEBOUNCE_MS` 节流问一次 mod —— 这两个布尔随每次输入变化，
  // 不节流就是每敲一个字跑一遍 hook。回包经 ChatApp 推回来，这里只管发。
  const isDraft = message.trim() !== "";
  useEffect(() => {
    if (!onRequestModHint) return;
    const timer = setTimeout(() => {
      onRequestModHint({ isDraft, isWorking: isStreaming });
    }, MOD_PROMPT_HINT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [isDraft, isStreaming, onRequestModHint]);

  // Context-usage indicator: the ring fill and the trailing number both
  // reflect the current usage (rounded up per spec); hovering pops a
  // design-system tooltip naming the number as the context usage (the same
  // text is the aria-label). Clicking it opens the `/context` popover
  // (a separate click target from the tooltip, which stays hover-only).
  // Both readings below are only consumed where the indicator is rendered,
  // i.e. when the host has reported a non-zero usage (see the JSX gate).
  const contextUsagePct =
    contextUsage !== undefined
      ? Math.min(100, Math.max(0, Math.ceil(contextUsage)))
      : undefined;
  const contextUsageLabel =
    contextUsagePct !== undefined && contextUsagePct > 0
      ? `上下文已使用 ${contextUsagePct}%`
      : "";
  const ringCircumference = 2 * Math.PI * 8;

  // ── 底栏「空间不足 → 图标档」（1023 评论：参考 codex，模型和权限都只显示图标）──
  // 纯 CSS 判断不了「放不放得下」：文字档的自然宽度随模型名 / 权限文案 / 上下文档位
  // 变化（同宽卡片下换一个长模型名就可能放不下），固定断点会在界面上「跳档」。
  // 所以按实际内容量一次，两条判据取或：①「文字档下有没有被压扁」——模型选择器是底栏
  // 里唯一可收缩的一档，一挤就先被压到比自己的文字还窄（此时文字会压到相邻控件上）；
  // ②「整行内容量是否超出可用宽度」——临时挂 `.is-measuring`（子项不许收缩）读自然宽度。
  // `.is-compact` 直接写在 DOM 类上（不经过 React 渲染，避免状态与量宽互相打架），
  // state 只用来决定要不要给图标档挂气泡。量宽在 rAF 里做、同一帧读+写，
  // 浏览器不会把中间的「文字档」画出来。
  //
  // 桌面端、插件端（VS Code / JetBrains）与远控页共用同一套判据、同一套收法：桌面端的
  // 「预览全屏」浮卡只有 420px、插件端的侧边栏默认 350–400px、手机上的远控页把按钮放大到
  // 40×40 后一行也放不下两个文字档（PM 3503127847500032 / 远控页「修改前询问」折行），
  // 三端都会挤到这条线上。图标档的**尺寸**按宿主密度分档（桌面 32×32 / 插件 22×22 /
  // 远控页触控档 40×40），见 ModelPicker.css、MessageInput.css 与 remote-page.css。
  const buttonsRowRef = useRef<HTMLDivElement>(null);
  const [compactRow, setCompactRow] = useState(false);
  useEffect(() => {
    const row = buttonsRowRef.current;
    if (!row) return;
    let raf = 0;
    const decide = () => {
      row.classList.remove("is-compact");
      // ① 文字档下这个控件已经被压得比自己的内容还窄 = 已经挤到相邻控件上了
      const pinched = [
        [".model-picker-container", ".model-picker-trigger"],
        [".permission-mode-container", ".permission-mode-select"],
      ].some(([cont, inner]) => {
        const c = row.querySelector<HTMLElement>(cont);
        const t = row.querySelector<HTMLElement>(inner);
        if (!c || !t) return false;
        return (
          t.getBoundingClientRect().width >
          c.getBoundingClientRect().width + 0.5
        );
      });
      // ② 整行在文字档下的自然宽度 vs 可用宽度（1px 容差：亚像素取整，别为 0.4px 反复跳档）
      row.classList.add("is-measuring");
      const needed = row.scrollWidth;
      row.classList.remove("is-measuring");
      const next = pinched || needed > row.clientWidth + 1;
      row.classList.toggle("is-compact", next);
      setCompactRow((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(decide);
    };
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(row);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
    // 这几项决定底栏里出现哪些控件 / 文案有多宽；换会话、切权限、用量变化都要重量
  }, [
    models,
    currentModel,
    permissionMode,
    contextUsagePct,
    showContextUsage,
    workdirSelector,
    isStreaming,
    compactRow,
  ]);

  // `/context` 浮层的锚点矩形：优先用量环，环没渲染（新会话首轮之前）时退回
  // 整条底栏（spec commands/context-command.md 场景 1/2）。
  //
  // 纵向取**输入框上沿**、横向取**输入框左缘** —— 与输入框上方那几个浮层同一族
  // （`.rewind-popup` / `.btw-panel` 是 `bottom: 100%` + 靠左，`.model-picker-menu`
  // / `.permission-mode-menu` / `.plus-menu` 也是 `left: 0`）。不从环本身长出去：
  // 环长在输入框**里面**且在最右端，往上展开会盖住输入框上半截，右对齐到环则
  // 让浮层悬在中间、右边一条空白，两种都跟既有 popover 对不齐。
  //
  // `bottom` 给到视口底 —— `placeAnchoredMenu` 先试「向下放得下」，这里要在语义
  // 上表示「下面没有空间」，它才会上翻。
  const getContextAnchorRect = useCallback((): MenuAnchorRect | null => {
    const el = contextRingRef?.current ?? buttonsRowRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const composer = el.closest(".input-wrapper")?.getBoundingClientRect();
    return {
      top: composer ? composer.top : rect.top,
      bottom: viewportSize().height,
      left: composer ? composer.left : rect.left,
      right: composer ? composer.right : rect.right,
    };
  }, [contextRingRef]);

  // Permission mode custom dropdown (roving-tabindex listbox shared with
  // the "+" menu via useRovingMenu; Escape returns to the trigger, Tab
  // leaves without changing the mode).
  const permMenuRef = useRef<HTMLDivElement>(null);
  const permMenuButtonRef = useRef<HTMLButtonElement>(null);

  const selectedPermissionIndex = Math.max(
    0,
    PERMISSION_MODES.findIndex(
      (m) => m.value === (permissionMode || "default"),
    ),
  );

  const permMenu = useRovingMenu(permMenuRef, {
    itemSelector: ".permission-mode-item",
    itemCount: PERMISSION_MODES.length,
    triggerRef: permMenuButtonRef,
    closeOnActivate: true,
    onActivate: (i) => {
      vscode.postMessage({
        command: "setPermissionMode",
        mode: PERMISSION_MODES[i].value,
      });
    },
  });

  // Open the permission-mode dropdown. Shared by the in-DOM Cmd/Ctrl+Shift+M
  // handler (VS Code / desktop when the key reaches the DOM) and the
  // JetBrains bridge, which forwards the key after swallowing the plugin host's
  // "Move Caret to Matching Brace" action (same pattern as history-search,
  // issue #1429). Focus moves to the currently selected option so Enter/Space
  // confirm and Escape closes without routing focus back through the
  // textarea first.
  const openPermissionModeMenu = useCallback(() => {
    permMenu.openMenu(selectedPermissionIndex);
  }, [permMenu, selectedPermissionIndex]);

  const { open: permMenuOpen } = permMenu;

  const [atMention, setAtMention] = useState<AtMentionState>({
    isActive: false,
    filterText: "",
    startPos: 0,
    endPos: 0,
  });
  const [slashCommand, setSlashCommand] = useState<SlashCommandState>({
    isActive: false,
    filterText: "",
    startPos: 0,
    endPos: 0,
  });
  const [suggestions, setSuggestions] = useState<FileItem[]>([]);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);

  // 发送时取 IDE 上下文内容的在途请求：reply 按 requestId 关联，超时兜底。
  const ideContextRequestRef = useRef<{
    requestId: string;
    resolve: (results: IdeContextResult[]) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  // IDE 上下文固定条目（@终端 / @问题）排在文件建议之前：条目由 webview 本地
  // 生成、按已输入的过滤文本筛选（宿主的真实读取发生在发送时，见 handleSend）。
  // 宿主没有 IDE 数据源（桌面端 / 远控页）时 buildIdeContextSuggestions 返回空。
  const ideSuggestions = useMemo(
    () =>
      atMention.isActive
        ? buildIdeContextSuggestions(atMention.filterText)
        : [],
    [atMention.isActive, atMention.filterText],
  );
  // 子代理条目由宿主随文件建议一起下发（`agentName` 判据，见
  // types/index.ts 的 FileItem）：排在文件之前——它们是稳定的小集合，被上百条
  // 文件结果压到下面就等于没有（spec multi-agent/subagent.md 验收场景 1）。
  // 过滤在 webview 做（与上面 IDE 固定条目同一套判据、同一处），宿主只负责
  // 「有哪些子代理」，不必各自再写一份名字/描述的匹配。
  const agentSuggestions = useMemo(() => {
    const filter = atMention.filterText.toLowerCase();
    return suggestions
      .filter((suggestion) => suggestion.agentName)
      .filter(
        (suggestion) =>
          !filter ||
          (suggestion.agentName ?? "").toLowerCase().includes(filter) ||
          (suggestion.agentDescription ?? "").toLowerCase().includes(filter),
      );
  }, [suggestions, atMention.filterText]);
  const fileSuggestions = useMemo(
    () => suggestions.filter((suggestion) => !suggestion.agentName),
    [suggestions],
  );
  const allSuggestions = useMemo(
    () => [...ideSuggestions, ...agentSuggestions, ...fileSuggestions],
    [ideSuggestions, agentSuggestions, fileSuggestions],
  );
  const [dropdownPosition, setDropdownPosition] = useState({
    top: 0,
    left: 0,
  });
  const [slashPopupPosition, setSlashPopupPosition] = useState({
    top: 0,
    left: 0,
  });
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [isHistorySearchVisible, setIsHistorySearchVisible] = useState(false);
  const [historyPopupPosition, setHistoryPopupPosition] = useState({
    top: 0,
    left: 0,
  });
  const [isComposing, setIsComposing] = useState(false);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(
    initialAttachedImages || [],
  );

  const textareaRef = useRef<HTMLDivElement>(null);
  const requestIdRef = useRef<string>("");
  /** 上一次上报给 `prompt.edit` 时的草稿正文 / 光标。差值就靠它与当前比出来。 */
  const prevEditTextRef = useRef<string | null>(null);
  const draftCursorRef = useRef(0);
  /** 递增的编辑序号：回执只认最后一次，晚到的旧回执不能盖掉用户新打的字。 */
  const editSeqRef = useRef(0);
  const lastEditRequestIdRef = useRef<string | null>(null);
  /**
   * 最后一次编辑**上报时**算出的全文（`prompt.edit` 回执按它判「插件有没有改写」）。
   * 不能拿它与当前 DOM 文本比：两次之间输入框里可能长出别的东西。
   */
  const lastEditExpectedTextRef = useRef<string | null>(null);
  /**
   * 草稿版本号（单调递增）：**每一次改写草稿**都 ++ —— 用户输入、`$.prompt.fill`、
   * 设置页回填、宿主切会话回填、插件改写落地、发送后清空。它与 `editSeqRef`
   * 刻意分开：后者只数「用户输入」这一种，前者数「这份草稿被谁动过」。
   */
  const draftVersionRef = useRef(0);
  /**
   * 最后一次 `prompt.edit` 上报时草稿所处的版本号。回执落地前要拿它与当前版本比：
   * 相等 = 这份草稿还是当初上报的那一份，改写可以按它算的偏移落地；不等 = 期间
   * 已被别人写过（`$.prompt.fill` 刚填了正文 / 用户切了会话 / 已经发送清空），
   * 那份改写落在一条已经不存在的基线上，套用只会把新内容整份盖掉。
   */
  const lastEditDraftVersionRef = useRef<number>(-1);
  /** 触发这次编辑的那一个按键（粘贴没有 keydown，就是 `undefined`）。 */
  const lastEditKeyRef = useRef<unknown>(undefined);
  const inputContentTimerRef = useRef<NodeJS.Timeout | null>(null);
  // 还在 150ms 防抖窗口里、尚未上报宿主的那份草稿。卸载时必须补发：打开设置页 /
  // 会话看板会把整个 pane 卸载，重挂载的输入框由宿主快照（setInitialState 的
  // inputContent）回填——不补发，最后一段输入就永远到不了宿主，返回对话窗口时
  // 输入框是空的（spec desktop-sessions.md「会话管理」场景 23）。
  const pendingDraftRef = useRef<{
    sessionId?: string;
    content: string;
  } | null>(null);
  const selectionChangeTimerRef = useRef<NodeJS.Timeout | null>(null);
  /**
   * 上一次检测时的光标偏移，用来跳过「光标没动」的重复检测（`null` = 追踪已
   * 失效，下一次必须检测）。
   *
   * **凡是绕过用户输入直接改写输入框 DOM 的地方，改完都要置 `null`**：会话切换
   * 回填草稿（`renderDraftContent`）、历史提示词回填、队列消息进入编辑、发送后
   * 清空。这些路径都不派发 `input` 事件，光标位置也不按用户的输入节奏变化，于是
   * 偏移量能「撞上」新内容里的同一个数字——切换会话后输入 `/`，偏移仍是上一次的
   * 1，判等直接 return，斜杠弹窗与 `@` 提及的检测整段被吞掉，界面上毫无反应
   * （2026-11-09 报障：新对话里输入斜杠没有任何反应，切到别的对话再切回来又恢复）。
   */
  const lastSelectionChangePosRef = useRef<number | null>(null);

  /**
   * `$.prompt.fill` 的落点（spec ecosystem/plugin-mods.md「把草稿填进输入框」）。
   *
   * 与用户自己打字等价、**不发送**。`replace` 换掉整份草稿（chip 一起没了，与
   * 设置页的 `loadDraft` 同一个语义）；`append` / 没有光标的 `insert` 接在末尾，
   * 已有内容时先空一行；有光标时 `insert` 插在光标处。写完后光标落在填入的文本
   * 之后，用户可以接着打。
   */
  const fillDraft = useCallback(
    ({ text, mode }: { text: string; mode: ModPromptFillMode }): boolean => {
      const div = textareaRef.current;
      if (!div) return false;

      // 草稿被写改：在飞的那份 `prompt.edit` 改写从此落在旧基线上（见 ref 注释）。
      draftVersionRef.current++;

      const selection = window.getSelection();
      const range =
        selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      const caretInside =
        mode === "insert" &&
        range !== null &&
        div.contains(range.commonAncestorContainer);

      if (mode === "replace") {
        div.replaceChildren(...plainTextNodes(text));
        // DOM 被重建，光标追踪随之失效（见 lastSelectionChangePosRef 的注释）。
        lastSelectionChangePosRef.current = null;
      } else if (caretInside && range) {
        range.deleteContents();
        const fragment = document.createDocumentFragment();
        const nodes = plainTextNodes(text);
        for (const node of nodes) fragment.appendChild(node);
        range.insertNode(fragment);
        const last = nodes[nodes.length - 1];
        if (last) range.setStartAfter(last);
        range.collapse(true);
        selection?.removeAllRanges();
        selection?.addRange(range);
      } else {
        // 与 `appendText` 同一口径：空草稿不额外插空行（否则用户看到一条孤零零
        // 的空行，光标还落在它下面）。
        if ((div.textContent ?? "").trim() !== "") {
          div.appendChild(document.createElement("br"));
        }
        div.append(...plainTextNodes(text));
      }

      // `innerText` 是排版后的文本，`textContent` 兜底没实现它的引擎；这个镜像
      // 只喂给状态里的 trim() 空判定（与 `appendText` 同一写法）。
      const mirror = div.innerText ?? div.textContent ?? "";
      setMessage(mirror);
      inputContentRef.current = mirror;
      vscode.postMessage({
        command: "updateInputContent",
        sessionId,
        content: serializeInputDraft(div, draftScopeKey),
      });

      div.focus();
      // 光标落到整份草稿的末尾（插入分支已经在上面把光标放好了，这里只处理
      // 「整份替换」与「接到末尾」两种）。
      if (!caretInside) {
        const after = window.getSelection();
        if (after) {
          const end = document.createRange();
          end.selectNodeContents(div);
          end.collapse(false);
          after.removeAllRanges();
          after.addRange(end);
        }
      }
      // 建议只在空草稿上摆（判据在 ChatApp 的 `desktopModPromptSuggest`）；草稿
      // 现在有内容了，那份建议就得让位 —— 否则暗字/让位态与真草稿并存，用户按
      // Tab 还会拿过期的建议把插件刚填的正文整份换掉（#2950 B4）。
      onModSuggestionDismiss?.();
      return true;
    },
    [vscode, sessionId, draftScopeKey, onModSuggestionDismiss],
  );

  // Expose focus method to parent component
  useImperativeHandle(ref, () => ({
    focus: () => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
    },
    triggerShortcut: (name: string) => {
      if (name === "history-search") {
        openHistorySearch();
      } else if (name === "open-permission-mode") {
        openPermissionModeMenu();
      }
    },
    // Appends text at the end of the input, keeping any existing content
    // (including @file chips and images) intact. Used by the desktop preview
    // element picker to batch element comments before sending.
    appendText: (text: string) => {
      const div = textareaRef.current;
      if (!div || !text) return;
      draftVersionRef.current++;
      if ((div.textContent ?? "").trim() === "") {
        div.replaceChildren();
      } else {
        div.appendChild(document.createElement("br"));
        div.appendChild(document.createElement("br"));
      }
      text.split("\n").forEach((line, i) => {
        if (i > 0) div.appendChild(document.createElement("br"));
        div.appendChild(document.createTextNode(line));
      });
      // `innerText` is the layout-aware text; the `textContent` fallback
      // covers engines that don't implement it, and only the state mirror's
      // trim() emptiness check consumes this value.
      const mirror = div.innerText ?? div.textContent ?? "";
      setMessage(mirror);
      inputContentRef.current = mirror;
      vscode.postMessage({
        command: "updateInputContent",
        sessionId,
        content: serializeInputDraft(div, draftScopeKey),
      });
      div.focus();
      // Caret to the end so the user can keep typing seamlessly.
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(div);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    },
    // Replaces the input content entirely with a plain-text draft (no chip).
    // Unlike appendText, any existing content is discarded — the settings page
    // uses this to hand the AI a prefilled prompt for creating/editing a
    // skill/subagent/hook/MCP entry.
    loadDraft: (text: string) => {
      const div = textareaRef.current;
      if (!div) return;
      draftVersionRef.current++;
      div.replaceChildren(...plainTextNodes(text));
      const mirror = div.innerText ?? div.textContent ?? "";
      setMessage(mirror);
      inputContentRef.current = mirror;
      vscode.postMessage({
        command: "updateInputContent",
        sessionId,
        content: mirror,
      });
      div.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(div);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    },
    // Loads a queued message's content into the input for editing (chip + body).
    // Called via ref from ChatApp so it only affects this pane's input, not every
    // pane in a split-view layout (window.postMessage would be received by all panes).
    loadQueuedEditContent,
    // Upload a dropped selection (desktop drag-and-drop).
    uploadFiles: (selection: DroppedSelection) => {
      readAndUploadFiles(selection);
    },
    fillDraft,
    getContextAnchorRect,
    /**
     * `$.prompt.read` 的取数点（spec「输入框里现在有什么」）：`fillDraft` 的反向
     * 操作，返回纯文本与光标位置。光标不在输入框里（用户点了别处）时按末尾算 ——
     * 插件要的是「接着会打在哪」的近似，不是选区本身。
     */
    readDraft: () => {
      const div = textareaRef.current;
      if (!div) return null;
      const text = div.innerText ?? div.textContent ?? "";
      const selection = window.getSelection();
      const range =
        selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      if (!range || !div.contains(range.commonAncestorContainer)) {
        return { text, cursor: text.length };
      }
      // 量到光标为止的文本长度。`Range.toString()` 只拼文本节点、不把 `<br>`
      // 算成换行，所以跨行时可能比 `innerText` 少几个字符；`cursor` 只是给插件
      // 的近似位置（真插入要走 `fillDraft`），夹到正文长度内即可。
      const upto = document.createRange();
      upto.selectNodeContents(div);
      upto.setEnd(range.endContainer, range.endOffset);
      return { text, cursor: Math.min(upto.toString().length, text.length) };
    },
    applyPromptEdit: ({
      requestId,
      text,
      cursor,
    }: {
      requestId: string;
      text: string;
      cursor: number;
    }): boolean => {
      if (requestId !== lastEditRequestIdRef.current) return false;
      const div = textareaRef.current;
      if (!div) return false;
      // 只比 requestId 不够：`$.prompt.fill`、宿主换会话回填、发送后清空都不改
      // requestId，但它们已经换掉了这份草稿 —— 回执按旧草稿算的偏移落在新内容上
      // = 把用户/插件刚写的东西整份盖掉（#2950 B6 / B5）。
      if (draftVersionRef.current !== lastEditDraftVersionRef.current)
        return false;
      // 没人改写这次编辑（钩子没返回、或返回的就是原文）：别动 DOM —— 重建会
      // 吃掉用户此刻的选区，看起来像「打着字光标突然跳”。
      //
      // 判据用**上报时算出的全文**，不是当前 DOM 的文本：两者之间插进来的东西
      // 会让比较假性不等（粘贴图片的标签先以占位符 `[image]` 被读走、React 随后
      // 才把可见文本换成 `@ 图片 1`），于是「插件没改写」被当成改写，整份输入框
      // 按纯文本重建，图片标签连同字节一起消失（桌面端 1.7.0 的「粘贴截图后只剩
      // `[image]`」就是这么来的）。
      if (text === lastEditExpectedTextRef.current) return false;
      if (text === (div.innerText ?? div.textContent ?? "")) return false;

      div.replaceChildren(...plainTextNodes(text));
      const mirror = div.innerText ?? div.textContent ?? "";
      setMessage(mirror);
      inputContentRef.current = mirror;
      vscode.postMessage({
        command: "updateInputContent",
        sessionId,
        content: serializeInputDraft(div, draftScopeKey),
      });

      // 光标落到插件给的位置（越界夹到正文里）。
      const offset = Math.max(0, Math.min(cursor, text.length));
      const at = findTextOffset(div, offset);
      const sel = window.getSelection();
      if (at && sel) {
        const range = document.createRange();
        range.setStart(at.node, at.offset);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      // DOM 被重建，光标追踪与「上一次草稿」跟着重置（否则下一次编辑会拿旧
      // 文本算差值，报出一段用户根本没做过的编辑）。
      lastSelectionChangePosRef.current = null;
      draftCursorRef.current = offset;
      prevEditTextRef.current = text;
      // 改写落地本身也是一次改写草稿：同一次上报若再来一份回执，不能重复套用。
      draftVersionRef.current++;
      onModSuggestionDismiss?.();
      return true;
    },
  }));

  // Auto-focus input on component mount
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.focus();
    }
  }, []);

  // Initialize message from inputContent prop
  // Use a ref to avoid re-running effect on every local message change
  const inputContentRef = useRef(inputContent);
  const prevSessionRef = useRef(sessionId);
  // Mirror the latest local message so the session-switch flush can read it
  // without depending on `message` in the effect deps: a message dep would
  // re-run this effect after every keystroke/appendText and wipe the input
  // with the (stale) inputContent prop the host last pushed.
  const messageRef = useRef(message);
  messageRef.current = message;
  // 草稿正文的「上一次」快照：`prompt.edit` 的差值靠它算。所有改写草稿的路径
  // （用户输入、填草稿、插件改写、宿主回填）都会走到 `setMessage`，同步放这里
  // 最省事 —— 漏一条就会把整份草稿报成一次「替换」。
  useEffect(() => {
    prevEditTextRef.current = message;
  }, [message]);
  // 回填草稿里的图片要挂上「点开预览」，那个回调定义在下面（粘贴路径）：
  // 用 ref 转一手，免得把它的声明拖到本 effect 前面来。
  const handleImagePreviewRef = useRef<(url: string, name: string) => void>(
    () => {},
  );
  // 首次挂载时 prop 就已经带着草稿——欢迎页要等 `state.initialized` 才挂载输入框，
  // 而 initialized 与 inputContent 是同一条 setInitialState 给的，所以「宿主回放
  // 草稿」和「输入框挂载」发生在同一帧：此时 inputContentRef 的初值就等于 prop，
  // 下面的值相等守卫会跳过首次播种，草稿留在宿主里、界面上却是空的（spec
  // desktop-sessions.md「会话管理」场景 23）。
  const initialSeedPendingRef = useRef(!!inputContent);
  // 上一次渲染时用上的那份回滚字节表：它可能晚于草稿到达（宿主先推快照、回执
  // 后到，或反过来），草稿没变也得把那个位置重新渲染成真标签。
  const appliedRewindImagesRef = useRef<
    ReadonlyArray<string | undefined> | undefined
  >(undefined);
  useEffect(() => {
    const prevSession = prevSessionRef.current;
    const sessionChanged = prevSession !== sessionId;
    prevSessionRef.current = sessionId;
    if (sessionChanged) {
      // A session switch is in flight. Cancel the pending debounce so the old
      // text can't land on the incoming session's draft, then flush the
      // outgoing session's draft — tagged with its sessionId so the host saves
      // it to the right conversation even if the pane has already switched.
      if (inputContentTimerRef.current) {
        clearTimeout(inputContentTimerRef.current);
        inputContentTimerRef.current = null;
      }
      // 这一份已在下面按「旧 sessionId + 实时文本」补发，待发记录随之作废，
      // 免得卸载时的补发把它重复报到新会话名下。
      pendingDraftRef.current = null;
      // 换会话就是换了一份草稿：旧会话那次编辑的改写回执此刻「仍然是最新的一次」
      // （`lastEditRequestIdRef` 只在输入时更新），若照单收下就会把旧会话的改写写进
      // 新会话的输入框（#2950 B5）。两处基线一起清。
      lastEditRequestIdRef.current = null;
      lastEditExpectedTextRef.current = null;
      lastEditDraftVersionRef.current = -1;
      const div = textareaRef.current;
      const text = div
        ? serializeInputDraft(div, draftImageScopeKey(prevSession, paneId))
        : messageRef.current;
      if (text) {
        vscode.postMessage({
          command: "updateInputContent",
          sessionId: prevSession,
          content: text,
        });
      }
    }
    // Reset unconditionally on a session switch — the old and new drafts can
    // be equal, which the value-equality guard below can't distinguish.
    // 首次挂载带着草稿那一次也照写（见 initialSeedPendingRef）。
    const seedOnMount = initialSeedPendingRef.current;
    initialSeedPendingRef.current = false;
    // 回滚回填的图片字节（spec commands/rewind-command.md 场景 10）：只在草稿
    // 与那条被回滚消息的正文逐字相同时才算「同一份草稿」，否则宁可不用。
    const rewindImages =
      rewindDraft && rewindDraft.content === (inputContent ?? "")
        ? rewindDraft.images
        : undefined;
    if (
      sessionChanged ||
      seedOnMount ||
      (inputContent !== undefined &&
        inputContent !== inputContentRef.current) ||
      // 字节表晚到：草稿值没变，但那次是用文本占位渲染的，得补渲染一次。
      (rewindImages !== undefined &&
        rewindImages !== appliedRewindImagesRef.current)
    ) {
      appliedRewindImagesRef.current = rewindImages;
      inputContentRef.current = inputContent ?? "";
      setMessage(inputContent ?? "");
      // 草稿由宿主回填（切会话 / 首次挂载带草稿）：同样是一次改写草稿，在飞的
      // `prompt.edit` 回执从此落在旧基线上（与上面清 requestId 是同一件事的两面）。
      draftVersionRef.current++;
      // 内容由宿主回填、未经过用户输入：让光标位置追踪失效，否则新会话里第一次
      // 输入会撞上旧会话留下的偏移量而被判成「光标没动」，弹窗不再出现。
      lastSelectionChangePosRef.current = null;
      if (textareaRef.current) {
        // 草稿里带引用标记（`[@file:…]` / `[Selection: …]` / `[@ide:…]` / 图片）
        // 时必须还原成标签——直接写 innerText 会把它们变成纯文本，引用随消息
        // 发出去时就失效了（缺陷 3503216687855872）。
        const seeded = renderDraftContent(
          textareaRef.current,
          inputContent ?? "",
          {
            scopeKey: draftScopeKey,
            images: rewindImages,
            onImageClick: (url, name) =>
              handleImagePreviewRef.current(url, name),
          },
        );
        // 回填的图片被还原成真标签后，立刻把草稿按同一条序列化上报一次：宿主
        // 那份草稿就地升级成 `[@image:<id>]`（字节同时登记进本地存储），这样
        // 重挂载 / 开设置页回来仍是图片，而不是只剩 `[imageN]` 这段文本。
        if (seeded > 0) {
          vscode.postMessage({
            command: "updateInputContent",
            sessionId,
            content: serializeInputDraft(textareaRef.current, draftScopeKey),
          });
        }
      }
    }
  }, [inputContent, sessionId, paneId, vscode, draftScopeKey, rewindDraft]);

  // Initialize attached images from initialAttachedImages prop
  useEffect(() => {
    if (initialAttachedImages !== undefined) {
      setAttachedImages(initialAttachedImages);
    }
  }, [initialAttachedImages]);

  // Close dropdown helper
  const closeDropdown = useCallback(() => {
    setAtMention({ isActive: false, filterText: "", startPos: 0, endPos: 0 });
    setSuggestions([]);
    setSelectedIndex(0);
    setIsLoadingSuggestions(false);
  }, []);

  // Close 指令 popup helper
  const closeSlashCommandPopup = useCallback(() => {
    setSlashCommand({
      isActive: false,
      filterText: "",
      startPos: 0,
      endPos: 0,
    });
    setSlashCommands([]);
    setSelectedSlashIndex(0);
  }, []);

  const closeHistorySearch = useCallback(() => {
    setIsHistorySearchVisible(false);
    if (textareaRef.current) {
      // Use setTimeout to ensure focus is returned after any other click events are processed
      const textarea = textareaRef.current;
      setTimeout(() => {
        textarea.focus();
      }, 0);
    }
  }, []);

  const handleHistorySelect = useCallback(
    (prompt: string) => {
      if (!textareaRef.current) return;

      // Set the prompt as the new message
      textareaRef.current.innerText = prompt;
      setMessage(prompt);
      // DOM 被整体替换（非用户输入），光标追踪随之失效。
      lastSelectionChangePosRef.current = null;
      draftVersionRef.current++;

      // Update extension state
      vscode.postMessage({
        command: "updateInputContent",
        content: prompt,
      });

      // Focus and move cursor to end
      textareaRef.current.focus();
      const range = document.createRange();
      const selection = window.getSelection();
      range.selectNodeContents(textareaRef.current);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);

      closeHistorySearch();
    },
    [vscode, closeHistorySearch],
  );

  // Load content for editing a queued message.
  // Per design (Figma 2196:1055): the input starts with a read-only inline chip
  // "编辑队列消息" (contentEditable=false, blue-teal text) followed by a space and
  // the editable message body. Deleting the chip exits edit mode; convertToMarkdown
  // skips the chip so the sent markdown is just the body.
  const loadQueuedEditContent = useCallback(
    (text: string) => {
      if (!textareaRef.current) return;

      // Reset the editor content, then build chip + space + body.
      textareaRef.current.innerHTML = "";
      // DOM 被重建（非用户输入），光标追踪随之失效。
      lastSelectionChangePosRef.current = null;
      draftVersionRef.current++;

      const chip = document.createElement("span");
      chip.className = "queued-edit-chip";
      chip.contentEditable = "false";
      chip.setAttribute("data-queued-edit-chip", "true");
      chip.innerText = "编辑队列消息";
      textareaRef.current.appendChild(chip);

      // Space between chip and body.
      textareaRef.current.appendChild(document.createTextNode(" "));

      // Editable body.
      const bodyNode = document.createTextNode(text);
      textareaRef.current.appendChild(bodyNode);

      setMessage(textareaRef.current.innerText);

      vscode.postMessage({
        command: "updateInputContent",
        content: serializeInputDraft(textareaRef.current, draftScopeKey),
      });

      // Focus and move cursor to end of the body.
      textareaRef.current.focus();
      const range = document.createRange();
      const selection = window.getSelection();
      range.selectNodeContents(textareaRef.current);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    },
    [vscode, draftScopeKey],
  );

  // Detect 指令 in text
  const detectSlashCommand = useCallback(
    (text: string, cursorPos: number): SlashCommandState => {
      // Find the last / symbol before cursor position
      let slashPos = -1;
      for (let i = cursorPos - 1; i >= 0; i--) {
        if (text[i] === "/") {
          slashPos = i;
          break;
        }
        // Stop if we hit whitespace or newline
        if (text[i] === " " || text[i] === "\n") {
          break;
        }
      }

      if (slashPos === -1) {
        return { isActive: false, filterText: "", startPos: 0, endPos: 0 };
      }

      // Check if / is at start of line or preceded by whitespace
      const isValidPosition = slashPos === 0 || /\s/.test(text[slashPos - 1]);
      if (!isValidPosition) {
        return { isActive: false, filterText: "", startPos: 0, endPos: 0 };
      }

      // Extract filter text after /
      const afterSlash = text.slice(slashPos + 1, cursorPos);

      // Check if filter text contains invalid characters
      if (/\s/.test(afterSlash)) {
        return { isActive: false, filterText: "", startPos: 0, endPos: 0 };
      }

      return {
        isActive: true,
        filterText: afterSlash,
        startPos: slashPos,
        endPos: cursorPos,
      };
    },
    [],
  );

  // Detect @ mention in text
  const detectAtMention = useCallback(
    (text: string, cursorPos: number): AtMentionState => {
      // Find the last @ symbol before cursor position
      let atPos = -1;
      for (let i = cursorPos - 1; i >= 0; i--) {
        if (text[i] === "@") {
          atPos = i;
          break;
        }
        // Stop if we hit whitespace or newline
        if (text[i] === " " || text[i] === "\n") {
          break;
        }
      }

      if (atPos === -1) {
        return { isActive: false, filterText: "", startPos: 0, endPos: 0 };
      }

      // Check if @ is at start of line or preceded by whitespace
      const charBefore = text[atPos - 1];
      const isValidPosition = atPos === 0 || /\s/.test(charBefore);
      if (!isValidPosition) {
        return { isActive: false, filterText: "", startPos: 0, endPos: 0 };
      }

      // Extract filter text after @
      const afterAt = text.slice(atPos + 1, cursorPos);

      // Check if filter text contains invalid characters
      if (/\s/.test(afterAt)) {
        return { isActive: false, filterText: "", startPos: 0, endPos: 0 };
      }

      return {
        isActive: true,
        filterText: afterAt,
        startPos: atPos,
        endPos: cursorPos,
      };
    },
    [],
  );

  // Calculate dropdown position based on cursor
  const calculateDropdownPosition = useCallback(() => {
    if (!textareaRef.current) return { top: 0, left: 0 };

    const textarea = textareaRef.current;

    // Position at textarea top - CSS transform will move it up by dropdown height
    // This ensures the dropdown appears above the input with proper spacing
    return {
      top: textarea.offsetTop,
      left: textarea.offsetLeft,
    };
  }, []);

  // Handle input clearing when requested by parent
  useEffect(() => {
    if (shouldClearInput) {
      setMessage("");
      // 草稿被清空也是一次改写：在飞的 `prompt.edit` 回执不能再落进来。
      draftVersionRef.current++;
      // Clear persisted input content
      vscode.postMessage({
        command: "updateInputContent",
        sessionId,
        content: "",
      });
      setAttachedImages([]);
      closeDropdown();
      onInputCleared?.();
    }
  }, [shouldClearInput, onInputCleared, vscode, closeDropdown, sessionId]);

  // Request file suggestions from extension
  const requestFileSuggestions = useCallback(
    (filterText: string) => {
      const requestId = Date.now().toString();
      requestIdRef.current = requestId;
      setIsLoadingSuggestions(true);

      vscode.postMessage({
        command: "requestFileSuggestions",
        filterText: filterText,
        requestId: requestId,
      });
    },
    [vscode],
  );

  // Request 指令 from extension
  const requestSlashCommands = useCallback(
    (filterText: string) => {
      vscode.postMessage({
        command: "requestSlashCommands",
        filterText: filterText,
      });
    },
    [vscode],
  );

  // Remembers the caret position when the input loses focus. The browser
  // resets the caret to the start when focus() is called from an async
  // insertion (e.g. upload success), so those paths restore the pre-blur
  // position instead of inserting at the wrong spot.
  const lastCaretOffsetRef = useRef<number | null>(null);

  const handleInputBlur = useCallback(() => {
    const selection = window.getSelection();
    if (
      selection &&
      selection.rangeCount > 0 &&
      textareaRef.current?.contains(selection.getRangeAt(0).startContainer)
    ) {
      const range = selection.getRangeAt(0);
      if (range.startContainer.nodeType === Node.TEXT_NODE) {
        lastCaretOffsetRef.current = textOffsetOf(
          textareaRef.current,
          range.startContainer,
          range.startOffset,
        );
      }
    }
  }, []);

  // The insertion point for async tag insertions: the pre-blur caret
  // snapshot first, then the live selection when the input never lost focus,
  // else null (caller falls back to the end of the input).
  const resolveInsertionPoint = useCallback((): {
    node: Node;
    offset: number;
  } | null => {
    const input = textareaRef.current;
    if (!input) return null;

    if (lastCaretOffsetRef.current !== null) {
      // The snapshot can go stale — the input is emptied on send (and on
      // manual delete) without resetting it, so the offset can exceed the
      // current text length and resolve to nothing. Only trust it when it
      // still maps to a position; otherwise fall through.
      const fromSnapshot = findTextOffset(input, lastCaretOffsetRef.current);
      if (fromSnapshot) return fromSnapshot;
    }

    const selection = window.getSelection();
    if (
      selection &&
      selection.rangeCount > 0 &&
      input.contains(selection.getRangeAt(0).startContainer)
    ) {
      const range = selection.getRangeAt(0);
      return { node: range.startContainer, offset: range.startOffset };
    }
    return null;
  }, []);

  // Handle inserting uploaded file paths into the input
  const insertUploadedFilePaths = useCallback(
    (uploadedFiles: string[]) => {
      if (!textareaRef.current || uploadedFiles.length === 0) return;

      // Focus the input first; the browser resets the caret to the start, so
      // the insertion point must come from the pre-blur snapshot (or the
      // live selection when the input never lost focus).
      textareaRef.current.focus();

      // Insert at the saved/pre-blur caret position; fall back to the end of
      // the input when no reliable position exists.
      let range: Range;
      const insertPoint = resolveInsertionPoint();
      if (insertPoint) {
        range = document.createRange();
        range.setStart(insertPoint.node, insertPoint.offset);
        range.collapse(true);
      } else {
        // 无可靠插入点（光标快照过期 / 实时选区不在输入框内）：插到末尾而不是丢弃，
        // 失败不再静默 —— 界面上没反应时至少能从 console 定位。
        console.warn(
          "[MessageInput] 上传文件路径无法解析插入位置，已回退到输入框末尾",
        );
        range = document.createRange();
        range.selectNodeContents(textareaRef.current);
        range.collapse(false);
      }

      uploadedFiles.forEach((filePath) => {
        const fileName = filePath.split(/[/\\]/).pop() || filePath;

        const tagSpan = document.createElement("span");
        tagSpan.className = "context-tag-container";
        tagSpan.contentEditable = "false";
        tagSpan.setAttribute("data-path", filePath);
        tagSpan.setAttribute("data-name", fileName);
        tagSpan.innerText = `[@file:${filePath}]`;

        const root = ReactDOM.createRoot(tagSpan);
        // 同步提交：末尾那次 `input` 事件里 `handleInput` 会读 `innerText` 当镜像
        // 文本（也随 `prompt.edit` 上报给插件）。渲染晚一步提交，读到的就是上面那句
        // 内部占位符 `[@file:…]` —— 插件的拼写/改写会按标记串算偏移，一次改写落地
        // 就把文件引用压成字面量（#2950 B2，与已修的图片粘贴同一个根因）。
        flushSync(() => {
          root.render(<ContextTag name={fileName} path={filePath} />);
        });

        range.insertNode(tagSpan);
        range.setStartAfter(tagSpan);

        // Add space after each tag
        const space = document.createTextNode(" ");
        range.insertNode(space);
        range.setStartAfter(space);
      });

      range.collapse(true);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);

      // Trigger input event to update message state
      const inputEvent = new Event("input", { bubbles: true });
      textareaRef.current?.dispatchEvent(inputEvent);

      closeDropdown();
    },
    [closeDropdown, resolveInsertionPoint],
  );

  // Handle inserting selection tags into the input
  const insertSelectionTag = useCallback(
    (selection: {
      fileName: string;
      filePath: string;
      startLine: number;
      endLine: number;
      isEmpty?: boolean;
    }) => {
      if (!textareaRef.current || !selection || selection.isEmpty) return;

      // Focus the input first; the browser resets the caret to the start, so
      // the insertion point must come from the pre-blur snapshot (or the
      // live selection when the input never lost focus).
      textareaRef.current.focus();

      const insertPoint = resolveInsertionPoint();
      // Insert at the saved/pre-blur caret position; fall back to the end of
      // the input when no reliable position exists (same contract as
      // insertUploadedFilePaths) so a stale caret snapshot can never make the
      // tag disappear silently.
      let range: Range;
      if (insertPoint) {
        range = document.createRange();
        range.setStart(insertPoint.node, insertPoint.offset);
        range.setEnd(insertPoint.node, insertPoint.offset);
      } else {
        // 无可靠插入点（光标快照过期 / 实时选区不在输入框内）：插到末尾而不是丢弃，
        // 失败不再静默 —— 界面上没反应时至少能从 console 定位。
        console.warn(
          "[MessageInput] 选区标签无法解析插入位置，已回退到输入框末尾",
        );
        range = document.createRange();
        range.selectNodeContents(textareaRef.current);
        range.collapse(false);
      }

      const fileName =
        selection.fileName.split(/[/\\]/).pop() || selection.fileName;
      const displayName = `${fileName}#${selection.startLine}-${selection.endLine}`;

      const tagSpan = document.createElement("span");
      tagSpan.className = "context-tag-container";
      tagSpan.contentEditable = "false";
      tagSpan.setAttribute("data-path", selection.filePath);
      tagSpan.setAttribute("data-name", fileName);
      tagSpan.setAttribute("data-start-line", String(selection.startLine));
      tagSpan.setAttribute("data-end-line", String(selection.endLine));
      tagSpan.setAttribute("data-is-selection", "true");
      tagSpan.innerText = `[Selection: ${selection.filePath}|${fileName}#${selection.startLine}-${selection.endLine}]`;

      const root = ReactDOM.createRoot(tagSpan);
      // 同步提交，理由同 `insertUploadedFilePaths`：下面紧接着派发的 `input`
      // 事件会读 `innerText`，晚一步读到的是 `[Selection: …]` 这段内部标记
      // （#2950 B2）。
      flushSync(() => {
        root.render(
          <ContextTag
            name={displayName}
            path={selection.filePath}
            onClick={() => {
              vscode.postMessage({
                command: "openFile",
                path: selection.filePath,
                startLine: selection.startLine,
                endLine: selection.endLine,
              });
            }}
          />,
        );
      });

      range.deleteContents();
      range.insertNode(tagSpan);
      range.setStartAfter(tagSpan);

      // Add space after the tag
      const space = document.createTextNode(" ");
      range.insertNode(space);
      range.setStartAfter(space);

      range.collapse(true);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);

      // Trigger input event to update message state
      const inputEvent = new Event("input", { bubbles: true });
      textareaRef.current?.dispatchEvent(inputEvent);
    },
    [vscode, resolveInsertionPoint],
  );

  // Listen for file suggestions response from extension
  useHostMessage((data) => {
    if (data.command === "ideContextResponse") {
      // 发送前那一笔 IDE 上下文读取的回执：requestId 对上才消费（晚到的旧回复
      // 即弃），清掉超时定时器并放行发送。
      const pending = ideContextRequestRef.current;
      if (pending && data.requestId === pending.requestId) {
        clearTimeout(pending.timer);
        ideContextRequestRef.current = null;
        pending.resolve(Array.isArray(data.results) ? data.results : []);
      }
      return;
    }
    if (data.command === "fileSuggestionsResponse") {
      // Only process if this is the latest request
      if (data.requestId === requestIdRef.current) {
        setSuggestions(data.suggestions || []);
        setSelectedIndex(0);
        setIsLoadingSuggestions(false);
      }
    } else if (data.command === "fileSuggestionsError") {
      if (data.requestId === requestIdRef.current) {
        setSuggestions([]);
        setIsLoadingSuggestions(false);
        console.error("File suggestions error:", data.error);
      }
    } else if (data.command === "slashCommandsResponse") {
      setSlashCommands(data.commands || []);
      setSelectedSlashIndex(0);
    } else if (data.command === "slashCommandsError") {
      setSlashCommands([]);
      console.error("指令错误:", data.error);
    } else if (data.command === "uploadSuccess") {
      // Insert uploaded file paths into the input after the @ symbol.
      // In split view the host echoes the originating paneId; a reply for
      // another pane must not insert into this input. Inline (not the hook's
      // paneId option): the other commands here are untagged and pane
      // instances must still receive them.
      if (paneId !== undefined && data.paneId !== paneId) return;
      if (data.uploadedFiles && data.uploadedFiles.length > 0) {
        insertUploadedFilePaths(data.uploadedFiles);
      }
    } else if (data.command === "uploadError") {
      // The host reports two shapes: a per-file failure list (`errors` + a
      // summary `message`) and a whole-handler failure (`error`). Reading only
      // `error` logged `undefined` for the common case. The user-visible half
      // lives on the host side (desktop toast / IDE notification), so this is
      // just the console trail — keep it accurate.
      const errors = (data as { errors?: string[] }).errors;
      console.error(
        "文件上传失败:",
        (data as { message?: string }).message ??
          (data as { error?: string }).error,
        errors ?? "",
      );
    } else if (data.command === "addSelectionToInput") {
      insertSelectionTag(data.selection);
    }
  });

  // Handle image preview
  const handleImagePreview = useCallback((url: string, name: string) => {
    // Create a temporary modal for image preview
    const modal = document.createElement("div");
    modal.className = "image-preview-modal";
    modal.onclick = () => document.body.removeChild(modal);

    const img = document.createElement("img");
    img.src = url;
    img.alt = name;
    img.onclick = (e) => e.stopPropagation();

    const closeBtn = document.createElement("div");
    closeBtn.className = "image-preview-close";
    closeBtn.innerHTML =
      '<svg width="24" height="24" viewBox="0 0 17 17" fill="none"><path d="M8.51 2.5 L9.19 3.17 V7.84 H13.84 L14.51 8.51 H13.84 V9.19 H9.19 V13.83 L8.51 14.5 V13.83 H7.84 V9.19 H3.17 L2.5 8.51 H3.17 V7.84 H7.84 V3.17 Z" fill="currentColor" transform="rotate(45 8.5 8.5)"/></svg>';

    modal.appendChild(img);
    modal.appendChild(closeBtn);
    document.body.appendChild(modal);
  }, []);
  useEffect(() => {
    handleImagePreviewRef.current = handleImagePreview;
  }, [handleImagePreview]);

  // Read files as base64 and post them to the host for upload. The paneId is
  // tagged on the request so the host can echo it back on uploadSuccess and
  // only the originating pane's input inserts the path chips (split view).
  const readAndUploadFiles = useCallback(
    ({ files, folders }: DroppedSelection) => {
      const fileArray = Array.from(files);
      if (folders.length > 0) {
        // 拖入的东西里有文件夹：这一端不读目录、也不上传它，直接说清楚
        // （spec desktop-file-panel.md 场景 8）。复用宿主既有的用户可见错误通道
        // ——VS Code/JetBrains 通知、桌面端系统消息，不新开一种 UI。
        vscode.postMessage({
          command: "showError",
          message: `不支持拖入文件夹：${folders.join("、")}`,
        });
      }
      // 混合拖拽时文件照常上传，部分成功不回滚（同场景 9）。
      if (fileArray.length === 0) return;
      const readers = fileArray.map((file) => {
        return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            resolve({
              name: file.name,
              size: file.size,
              type: file.type,
              data: reader.result,
            });
          };
          // `onerror` 的入参是事件而不是错误，直接 reject 它会让下面拿不到 message
          // （提示里打出 `undefined`）；真正的错误在 `reader.error` 上。
          reader.onerror = () => reject(reader.error ?? new Error("读取失败"));
          reader.readAsArrayBuffer(file);
        });
      });

      Promise.all(readers)
        .then((fileDataArray) => {
          vscode.postMessage({
            command: "uploadFilesToArtifacts",
            files: fileDataArray,
            ...(paneId !== undefined ? { paneId } : {}),
          });
        })
        .catch((error) => {
          console.error("Error reading files:", error);
          vscode.postMessage({
            command: "showError",
            message:
              "读取文件失败: " +
              (error instanceof Error ? error.message : String(error)),
          });
        });
    },
    [vscode, paneId],
  );

  // Handle file upload
  const handleFileUpload = useCallback(() => {
    // Create a hidden file input element
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.multiple = true; // Support multiple file selection
    fileInput.style.display = "none";

    fileInput.onchange = (event) => {
      const files = (event.target as HTMLInputElement).files;
      if (files && files.length > 0) {
        // 选择器只能选文件（没有 webkitdirectory），所以这里永远没有文件夹。
        readAndUploadFiles({ files, folders: [] });
      }

      // Cleanup
      document.body.removeChild(fileInput);
    };

    // Trigger file selection dialog
    document.body.appendChild(fileInput);
    fileInput.click();

    // Close the dropdown after triggering upload
    closeDropdown();
  }, [readAndUploadFiles, closeDropdown]);

  // Handle "/" toolbar button: focus the input and insert a "/" at the cursor/end so the
  // existing handleInput -> detectSlashCommand -> requestSlashCommands flow opens the popup.
  const handleSlashButtonClick = useCallback(() => {
    if (!textareaRef.current) return;

    textareaRef.current.focus();

    const selection = window.getSelection();
    if (!selection) return;

    let range: Range;
    if (
      selection.rangeCount > 0 &&
      textareaRef.current.contains(selection.getRangeAt(0).startContainer)
    ) {
      range = selection.getRangeAt(0);
    } else {
      range = document.createRange();
      range.selectNodeContents(textareaRef.current);
      range.collapse(false);
    }

    const slashNode = document.createTextNode("/");
    range.insertNode(slashNode);
    range.setStartAfter(slashNode);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);

    // Trigger input event so the slash-command detection runs and the popup appears.
    const inputEvent = new Event("input", { bubbles: true });
    textareaRef.current.dispatchEvent(inputEvent);
  }, []);

  // Handle file selection
  const handleFileSelect = useCallback(
    (file: FileItem) => {
      if (!textareaRef.current) return;
      if (!atMention.isActive) {
        closeDropdown();
        return;
      }

      // Create the tag element
      const tagSpan = document.createElement("span");
      tagSpan.className = "context-tag-container"; // Wrapper for React component
      tagSpan.contentEditable = "false";

      // 标签的 React 内容按分支先算出来，下面统一同步提交（#2950 B2）。
      let tagContent: React.ReactElement;

      // 子代理条目：标签只留点名标记，判定与注入都在 SDK（spec
      // multi-agent/subagent.md「显式子代理调用」）。
      const agentName = file.agentName;
      if (agentName) {
        tagSpan.setAttribute("data-agent-name", agentName);
        tagSpan.setAttribute("data-path", `agent:${agentName}`);
        tagSpan.setAttribute("data-name", agentName);
        tagSpan.setAttribute("data-is-image", "false");
        tagSpan.innerText = `[@agent:${agentName}]`;
        tagContent = (
          <ContextTag name={agentName} path={`agent:${agentName}`} />
        );
      } else {
        // IDE 上下文条目（@终端 / @问题）：不是文件引用，标签只留一个标记，内容
        // 在发送那一刻才向宿主取（spec ui/ide-context-mentions.md）。
        const ideProvider = file.ideContext;
        const ideInfo = ideProvider
          ? ideContextProviderInfo(ideProvider)
          : undefined;
        if (ideProvider && ideInfo) {
          tagSpan.setAttribute("data-ide-context", ideProvider);
          tagSpan.setAttribute("data-path", `ide:${ideProvider}`);
          tagSpan.setAttribute("data-name", ideInfo.label);
          tagSpan.setAttribute("data-is-image", "false");
          tagSpan.innerText = ideContextMarker(ideProvider);
          tagContent = (
            <ContextTag name={ideInfo.label} path={`ide:${ideProvider}`} />
          );
        } else {
          tagSpan.setAttribute("data-path", file.relativePath);
          tagSpan.setAttribute("data-name", file.name);
          tagSpan.innerText = `[@file:${file.relativePath}]`;

          // 普通文件引用：图片文件也一样，不可点击、没有预览入口
          // （spec ui/file-selector.md 场景 1）。
          tagContent = <ContextTag name={file.name} path={file.relativePath} />;
        }
      }

      // 同步提交，理由同 `insertUploadedFilePaths`：下面那次 `input` 会读
      // `innerText`，晚一步提交读到的就是 `[@agent:…]` / `[@file:…]` / ide marker
      // 这些内部标记，随 `prompt.edit` 报给插件（#2950 B2）。
      const root = ReactDOM.createRoot(tagSpan);
      flushSync(() => root.render(tagContent));

      // Locate the '@' + filter text to replace. Prefer the live DOM selection
      // when it still points into the input's text node (keyboard Enter): the
      // atMention snapshot may be stale if the 200ms detection debounce has not
      // fired yet, so it would only cover the '@'. Fall back to atMention when
      // the selection sits on the popup item (mouse click), where the old
      // text-node check silently no-op'd (same failure mode as the slash popup).
      textareaRef.current.focus();

      let start: { node: Text; offset: number } | null = null;
      let end: { node: Text; offset: number } | null = null;

      const selection = window.getSelection();
      if (
        selection &&
        selection.rangeCount > 0 &&
        textareaRef.current.contains(selection.getRangeAt(0).startContainer)
      ) {
        const selRange = selection.getRangeAt(0);
        if (selRange.startContainer.nodeType === Node.TEXT_NODE) {
          const text = selRange.startContainer.textContent || "";
          const lastAtIndex = text.lastIndexOf("@", selRange.startOffset - 1);
          // A zero-length range (caret at the very start, e.g. after focus()
          // reset it) would delete nothing and insert the tag *before* the
          // '@' — reject it and fall back to the atMention snapshot instead.
          if (lastAtIndex !== -1 && selRange.startOffset > lastAtIndex) {
            start = {
              node: selRange.startContainer as Text,
              offset: lastAtIndex,
            };
            end = {
              node: selRange.startContainer as Text,
              offset: selRange.startOffset,
            };
          }
        }
      }

      if (!start || !end) {
        if (!atMention.isActive) {
          closeDropdown();
          return;
        }
        start = findTextOffset(textareaRef.current, atMention.startPos);
        end = findTextOffset(textareaRef.current, atMention.endPos);
      }

      if (start && end) {
        const range = document.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        range.deleteContents();

        // Insert the tag
        range.insertNode(tagSpan);

        // Insert a space after the tag
        const space = document.createTextNode(" ");
        range.setStartAfter(tagSpan);
        range.insertNode(space);

        // Move cursor after the space
        range.setStartAfter(space);
        range.setEndAfter(space);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);

        // Trigger input event to update message state
        const inputEvent = new Event("input", { bubbles: true });
        textareaRef.current?.dispatchEvent(inputEvent);
      }

      closeDropdown();
    },
    [closeDropdown, atMention],
  );

  // Handle 指令 selection
  const handleSlashCommandSelect = useCallback(
    (command: SlashCommand) => {
      if (!textareaRef.current) return;

      // 宿主本地 UI 指令（打开弹窗/设置页/面板）选中即执行，行为与光标位置无关，
      // 所以先处理它们：即使浏览器把选区塌在 contenteditable div 上（nodeType 1），
      // 鼠标点击也能生效。判据取自宿主下发的 `runOnSelect`，这里不再维护命令名
      // 名单——三个宿主各有自己的本地指令表，webview 抄一份必然漂移，漏同步的命令
      // 会掉进下面的「插入文本」分支。
      if (command.runOnSelect) {
        // 本地指令不能把 '/' 前的草稿整条清掉（历史 bug：无条件 innerHTML=""
        // 静默丢弃草稿）。与下方技能指令分支一致：仅删除 [startPos, endPos)
        // 的指令 token，保留其余文本，并把剩余文本上报宿主会话记忆。
        textareaRef.current.focus();

        const start = findTextOffset(
          textareaRef.current,
          slashCommand.startPos,
        );
        const end = findTextOffset(textareaRef.current, slashCommand.endPos);
        if (start && end) {
          const range = document.createRange();
          range.setStart(start.node, start.offset);
          range.setEnd(end.node, end.offset);
          range.deleteContents();

          const remaining = serializeInputDraft(
            textareaRef.current,
            draftScopeKey,
          );
          setMessage(remaining);
          // 立即持久化剩余草稿：随后打开的对话框/设置页可能卸载本输入框，
          // 会取消 handleInput 里 150ms 防抖的保存。
          vscode.postMessage({
            command: "updateInputContent",
            sessionId,
            content: remaining,
          });
        }

        closeSlashCommandPopup();
        onSendMessage(`/${command.name}`);
        return;
      }

      // Skill commands replace the '/' plus any filter text with the command name.
      // Locate the [startPos, endPos) span recorded by detectSlashCommand by walking
      // the text nodes, instead of relying on window.getSelection()'s startContainer
      // being a text node — which is not guaranteed when the user picks the command
      // with the mouse (the selection may collapse onto the contenteditable div
      // itself, nodeType 1, making the old text-node check silently no-op and the
      // first click fail to insert anything).
      textareaRef.current.focus();

      const start = findTextOffset(textareaRef.current, slashCommand.startPos);
      const end = findTextOffset(textareaRef.current, slashCommand.endPos);
      if (start && end) {
        const range = document.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        range.deleteContents();

        // 记下这条命令的参数提示；画不画由 `visibleArgumentHint` 按当前内容判定。
        setCommandArgumentHint(
          command.argumentHint
            ? { command: command.name, hint: command.argumentHint }
            : null,
        );

        const commandText = `/${command.name} `;
        const newNode = document.createTextNode(commandText);
        range.insertNode(newNode);
        // Move cursor after the inserted text
        range.setStartAfter(newNode);
        range.collapse(true);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);

        // Trigger input event to update message state
        const inputEvent = new Event("input", { bubbles: true });
        textareaRef.current.dispatchEvent(inputEvent);
      }

      closeSlashCommandPopup();
    },
    [
      closeSlashCommandPopup,
      onSendMessage,
      vscode,
      slashCommand,
      sessionId,
      draftScopeKey,
    ],
  );

  /**
   * 向宿主取 IDE 上下文内容（@终端 / @问题）。一次性查询：requestId 原样带回，
   * 不匹配的回复即弃；超时按「不可用」返回，消息照常发出——读不到插件端 不该让
   * 用户点发送后卡住（spec 边界情况「读数据有延迟」）。
   */
  const requestIdeContextContent = useCallback(
    (providers: IdeContextProvider[]): Promise<IdeContextResult[]> =>
      new Promise((resolve) => {
        const requestId = `ide-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        const timer = setTimeout(() => {
          ideContextRequestRef.current = null;
          resolve(
            providers.map((provider) => ({
              provider,
              ok: false,
              reason: "读取超时（插件端未响应）",
            })),
          );
        }, IDE_CONTEXT_TIMEOUT_MS);
        ideContextRequestRef.current = { requestId, resolve, timer };
        vscode.postMessage({
          command: "requestIdeContext",
          requestId,
          providers,
        });
      }),
    [vscode],
  );

  const handleSend = useCallback(() => {
    if (disabled) return;
    if (!textareaRef.current) return;

    const { markdown: rawMarkdown, images: extractedImages } =
      convertToMarkdown(textareaRef.current);
    const markdown = rawMarkdown.replace(/\u00A0/g, " ");
    const allImages = [...attachedImages, ...extractedImages];

    if (markdown.trim() || allImages.length > 0) {
      // Convert attached images to base64 format for SDK
      const images = allImages.map((img) => ({
        data: img.data, // This is already base64 data URL
        mediaType: img.mimeType,
      }));

      const dispatch = (text: string) => {
        if (editingQueuedId) {
          // Editing a queued message: update the queue entry instead of sending to AI
          onSubmitQueuedEdit?.(
            editingQueuedId,
            text,
            images.length > 0 ? images : undefined,
          );
        } else {
          onSendMessage(text, images.length > 0 ? images : undefined);
        }
      };

      const clearInput = () => {
        if (!textareaRef.current) return;
        textareaRef.current.innerHTML = "";
        // 发送后静默清空：下一次从这里开始输入是「新的一次编辑」，光标追踪必须失效。
        lastSelectionChangePosRef.current = null;
        // 刚打的那句话已经发出去了：在飞的 `prompt.edit` 回执若此刻落地，会在空
        // 输入框里凭空复活一句旧话（同一份基线已被清空）。
        draftVersionRef.current++;
        setMessage("");
        // Clear persisted input content
        vscode.postMessage({
          command: "updateInputContent",
          content: "",
        });
        // 图片已经随消息发出去了，本地存储里那份草稿图片不再需要。
        void clearDraftImages(draftScopeKey);
        setAttachedImages([]);
        closeDropdown();
      };

      const ideMentions = findIdeContextMentions(markdown);
      if (ideMentions.length === 0) {
        dispatch(markdown);
        clearInput();
        return;
      }

      // IDE 上下文（@终端 / @问题）：内容在**发送这一刻**取一次，取到后拼进正
      // 文再发（spec ui/ide-context-mentions.md）。输入框先清空——等待宿主这
      // 一小段时间里用户接着打字，不会被随后那次清空抹掉；正文快照已经取好。
      clearInput();
      void requestIdeContextContent(ideMentions).then((results) => {
        dispatch(assembleIdeContextBlocks(markdown, results));
      });
    }
  }, [
    disabled,
    attachedImages,
    onSendMessage,
    closeDropdown,
    vscode,
    editingQueuedId,
    onSubmitQueuedEdit,
    requestIdeContextContent,
    draftScopeKey,
  ]);

  // Open the history-search popup. Shared by the in-DOM Ctrl/Cmd+R handler and the
  // JetBrains bridge (which forwards the key after swallowing the IDE action — see
  // issue #1429). Kept as a plain function so the host can invoke it without a KeyEvent.
  const openHistorySearch = useCallback(() => {
    setHistoryPopupPosition(calculateDropdownPosition());
    setIsHistorySearchVisible(true);
  }, [calculateDropdownPosition]);

  // 「上传文件」要宿主的 artifacts 上传能力，远程控制 Web 页没有它
  // （spec remote/remote-web.md 场景 21）—— 页面上这一项不渲染，菜单里只剩
  // 历史提示词。
  const plusMenuItems = [
    ...(isRemotePageHost()
      ? []
      : [
          {
            label: "上传文件",
            run: () => handleFileUpload(),
          },
        ]),
    {
      label: "历史提示词",
      run: () => openHistorySearch(),
    },
  ];

  // "+" (add) custom dropdown, same roving keyboard model as the
  // permission-mode listbox via useRovingMenu. Declared after its
  // collaborators so onActivate can close over them.
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuButtonRef = useRef<HTMLButtonElement>(null);

  const plusMenu = useRovingMenu(plusMenuRef, {
    itemSelector: ".plus-menu-item",
    itemCount: plusMenuItems.length,
    triggerRef: plusMenuButtonRef,
    closeOnActivate: true,
    onActivate: (i) => plusMenuItems[i].run(),
  });

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      // 记下这次按键（`prompt.edit` 的 `e.key`）：粘贴 / 拖入没有 keydown，就不报。
      if (!MODIFIER_KEYS.has(event.key)) {
        lastEditKeyRef.current = event.key;
      }

      // Handle Cmd/Ctrl+Shift+M to open the permission mode menu (aligned
      // with Claude Code Desktop). preventDefault+stopPropagation also keeps
      // the chord away from host defaults that share it: VS Code's "Focus
      // Problems" and JetBrains' "Move Caret to Matching Brace". Matched on
      // `code` because Shift uppercases `key`.
      if (
        event.code === "KeyM" &&
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !isComposing
      ) {
        event.preventDefault();
        event.stopPropagation();
        openPermissionModeMenu();
        return;
      }

      // Handle Ctrl+R for history search
      if (
        event.key === "r" &&
        (event.ctrlKey || event.metaKey) &&
        !isComposing
      ) {
        event.preventDefault();
        event.stopPropagation();
        openHistorySearch();
        return;
      }

      // Handle Ctrl+B to background the current foreground task (same as CLI).
      // Only intercepted while a turn is running — when idle the key falls
      // through so the host keeps its own Ctrl+B binding (e.g. VS Code's
      // Toggle Sidebar). Still not taken over on the remote-control Web page:
      // that page has its own visible entry now (the button on the assistant
      // message, spec remote/remote-web.md 场景 11), a phone browser has no
      // physical Ctrl+B, and swallowing the chord there would only fight the
      // browser's own shortcuts.
      if (
        event.key === "b" &&
        (event.ctrlKey || event.metaKey) &&
        !isComposing &&
        !isRemotePageHost()
      ) {
        if (isStreaming) {
          event.preventDefault();
          event.stopPropagation();
          vscode.postMessage({ command: "backgroundCurrentTask" });
          return;
        }
      }

      // 暗色建议的采纳（spec「输入框里的建议与焦点」）：Tab 把它变成草稿。
      // 位置在斜杠/提及导航之前 —— 建议只在空草稿上摆（见 ChatApp 的判据），
      // 那两个下拉此刻都不活跃，不会抢走同一个 Tab。
      if (
        modSuggestion &&
        event.key === "Tab" &&
        !event.shiftKey &&
        !isComposing
      ) {
        event.preventDefault();
        event.stopPropagation();
        // 建议只在**空草稿**上摆（判据在 ChatApp 的 `desktopModPromptSuggest`）。
        // 摆上之后、按下 Tab 之前，草稿可能已被别人写过（`$.prompt.fill` 填了正文、
        // 宿主回填），此刻再按建议整份替换 = 吃掉那份正文（#2950 B4）。只接受
        // 「草稿仍然是空的」这一种情况，其余只撤建议。
        if ((textareaRef.current?.innerText ?? "").trim() === "") {
          fillDraft({ text: modSuggestion.text, mode: "replace" });
        }
        onModSuggestionDismiss?.();
        return;
      }

      // Handle 指令 navigation. Navigate over the display-ordered list so the
      // highlighted item, up/down movement, and Enter selection all match the
      // grouped order shown in the popup.
      if (slashCommand.isActive && slashCommands.length > 0) {
        const orderedCommands = orderSlashCommands(slashCommands);
        switch (event.key) {
          case "ArrowUp":
            event.preventDefault();
            setSelectedSlashIndex((prev: number) => Math.max(0, prev - 1));
            return;
          case "ArrowDown":
            event.preventDefault();
            setSelectedSlashIndex((prev: number) =>
              Math.min(orderedCommands.length - 1, prev + 1),
            );
            return;
          case "Tab":
          case "Enter":
            event.preventDefault();
            if (orderedCommands[selectedSlashIndex]) {
              handleSlashCommandSelect(orderedCommands[selectedSlashIndex]);
            }
            return;
          case "Escape":
            event.preventDefault();
            closeSlashCommandPopup();
            return;
        }
      }

      // Handle dropdown navigation
      if (atMention.isActive && allSuggestions.length > 0) {
        const maxIndex = allSuggestions.length - 1;

        switch (event.key) {
          case "ArrowUp":
            event.preventDefault();
            setSelectedIndex((prev: number) => Math.max(0, prev - 1));
            return;
          case "ArrowDown":
            event.preventDefault();
            setSelectedIndex((prev: number) => Math.min(maxIndex, prev + 1));
            return;
          case "Enter":
            event.preventDefault();
            if (allSuggestions[selectedIndex]) {
              handleFileSelect(allSuggestions[selectedIndex]);
            }
            return;
          case "Escape":
            event.preventDefault();
            if (isStreaming) {
              onAbortMessage();
            }
            closeDropdown();
            return;
        }
      }

      // Handle Esc key for interruption when focused and streaming
      if (event.key === "Escape" && isStreaming) {
        event.preventDefault();
        onAbortMessage();
        return;
      }

      // Normal behavior for Enter key
      if (event.key === "Enter" && !event.shiftKey && !isComposing) {
        event.preventDefault();
        handleSend();
      }
    },
    [
      slashCommand.isActive,
      slashCommands,
      selectedSlashIndex,
      handleSlashCommandSelect,
      closeSlashCommandPopup,
      atMention.isActive,
      allSuggestions,
      selectedIndex,
      handleFileSelect,
      closeDropdown,
      handleSend,
      isComposing,
      vscode,
      openHistorySearch,
      openPermissionModeMenu,
      isStreaming,
      onAbortMessage,
      modSuggestion,
      fillDraft,
      onModSuggestionDismiss,
    ],
  );

  // Handle cursor position changes - debounced to wait for user to stop moving cursor
  const handleSelectionChange = useCallback(() => {
    if (!textareaRef.current) return;

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;

    const range = selection.getRangeAt(0);
    const preCaretRange = range.cloneRange();
    preCaretRange.selectNodeContents(textareaRef.current);
    preCaretRange.setEnd(range.endContainer, range.endOffset);

    const cursorPos = preCaretRange.toString().length;
    // `prompt.edit` 要的「编辑之前光标在哪」就是这里量到的值：`select` 事件先于
    // 下一次 `input` 到达，所以 `handleInput` 里读到的是这次编辑之前的那个位置。
    draftCursorRef.current = cursorPos;

    // Skip if cursor position hasn't changed (avoid redundant work)
    if (cursorPos === lastSelectionChangePosRef.current) {
      return;
    }
    lastSelectionChangePosRef.current = cursorPos;

    // Debounce: reset timer on each cursor change, only execute when user stops
    if (selectionChangeTimerRef.current) {
      clearTimeout(selectionChangeTimerRef.current);
    }

    selectionChangeTimerRef.current = setTimeout(() => {
      if (!textareaRef.current) return;

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;

      const rng = sel.getRangeAt(0);
      const pre = rng.cloneRange();
      pre.selectNodeContents(textareaRef.current!);
      pre.setEnd(rng.endContainer, rng.endOffset);

      const textBeforeCursor = pre.toString();

      // `@` 文件提及：远控页现在也有宿主能力了（第二批解禁）——shim 把
      // `requestFileSuggestions` 转成 `searchFiles`，工作目录由宿主按会话取。
      // 这条门禁此前存在，是因为发出去没人应答、下拉永远停在「正在搜索文件…」；
      // 有了回执，那条理由随之消失（spec remote/remote-web.md「页面能执行的那批
      // 宿主命令」场景 7）。
      const mentionState: AtMentionState = detectAtMention(
        textBeforeCursor,
        textBeforeCursor.length,
      );
      const slashCommandState = detectSlashCommand(
        textBeforeCursor,
        textBeforeCursor.length,
      );

      if (!mentionState.isActive) {
        closeDropdown();
        setSuggestions([]);
        setIsLoadingSuggestions(false);
      } else {
        setAtMention(mentionState);
        setDropdownPosition(calculateDropdownPosition());
        requestFileSuggestions(mentionState.filterText);
      }

      if (!slashCommandState.isActive) {
        closeSlashCommandPopup();
      } else {
        setSlashCommand(slashCommandState);
        setSlashPopupPosition(calculateDropdownPosition());
        requestSlashCommands(slashCommandState.filterText);
      }
      selectionChangeTimerRef.current = null;
    }, SELECTION_CHANGE_DEBOUNCE_MS);
  }, [
    detectAtMention,
    detectSlashCommand,
    closeDropdown,
    closeSlashCommandPopup,
    calculateDropdownPosition,
    requestFileSuggestions,
    requestSlashCommands,
  ]);

  /**
   * 占位文案的开关：`data-empty` 由**可见内容**算出来（见 `isComposerVisuallyEmpty`），
   * CSS 用 `[data-empty="true"]::before` 画灰字，不再靠 `:empty` 猜。
   *
   * 维护方式选 MutationObserver 而不是逐个写点补一句同步：会改写输入框 DOM 的路径
   * 有十来条（用户输入、IME、粘贴/拖放、`renderDraftContent` 回填草稿、`loadDraft`、
   * `appendText`、`fillDraft`、插件 `prompt.edit` 改写、引用标签增删、撤销……），
   * 漏一处就是「占位不见」再复现一次。子节点与文本都在观察范围内，所有路径自动覆盖。
   */
  useEffect(() => {
    const div = textareaRef.current;
    if (!div) return;
    const syncEmptyState = () => {
      if (isComposerVisuallyEmpty(div)) div.setAttribute("data-empty", "true");
      else div.removeAttribute("data-empty");
    };
    syncEmptyState();
    const observer = new MutationObserver(syncEmptyState);
    observer.observe(div, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, []);

  const handleInput = useCallback(
    (event: React.FormEvent<HTMLDivElement>) => {
      const target = event.currentTarget;
      const newValue = target.innerText;

      // 输入删空后 contenteditable 常残留 `<br>` / 空 div / 零宽字符：清掉这些空壳，
      // 草稿序列化才干净（占位文案本身不再依赖这一步，判据见 `isComposerVisuallyEmpty`）。
      if (isComposerVisuallyEmpty(target)) {
        target.replaceChildren();
      }

      setMessage(newValue);

      // 一次编辑上报给插件（`prompt.edit`，spec「输入框里的建议与焦点」）：用
      // 前缀/后缀差值还原「替换掉的是哪一段」，插件据此做拼写检查、语法闸门。
      // 输入法组合期间不报 —— 组合中间的拼音串会把插件引到错误的改写上，而且
      // 一改就打断候选；组合结束那一次 `input` 才是用户真的写进去的字。
      if (!isComposing) {
        const prevText = prevEditTextRef.current;
        prevEditTextRef.current = newValue;
        if (prevText !== null && prevText !== newValue) {
          const limit = Math.min(prevText.length, newValue.length);
          let start = 0;
          while (start < limit && prevText[start] === newValue[start]) start++;
          // 后缀不能越过前缀（`aaaa` → `aa` 这种重复字里，两个方向都会一直相等）。
          let suffix = 0;
          while (
            suffix < limit - start &&
            prevText[prevText.length - 1 - suffix] ===
              newValue[newValue.length - 1 - suffix]
          ) {
            suffix++;
          }
          const requestId = `prompt-edit-${++editSeqRef.current}`;
          const inputText = newValue.slice(start, newValue.length - suffix);
          lastEditRequestIdRef.current = requestId;
          // 这一次编辑就是一份新草稿：版本 ++，并记下回执落地前它必须是哪个版本。
          lastEditDraftVersionRef.current = ++draftVersionRef.current;
          // 插件没改写时回执的全文就是它；回执按这一份判「有没有改写」。
          lastEditExpectedTextRef.current =
            prevText.slice(0, start) +
            inputText +
            prevText.slice(prevText.length - suffix);
          vscode.postMessage({
            command: "modPromptEdit",
            sessionId,
            // 分屏里每个 pane 各有一个输入框：带上自己的 pane，宿主的回包才认
            // 得回这一格（桌面端按 `paneId` 挑 agent，缺省会落到聚焦的那个）。
            ...(paneId === undefined ? {} : { paneId }),
            requestId,
            key: lastEditKeyRef.current,
            text: prevText,
            cursor: draftCursorRef.current,
            start,
            end: prevText.length - suffix,
            inputText,
          });
        }
        lastEditKeyRef.current = undefined;
      }

      // 用户一动输入框，暗色建议就不再是「他接着会打的字」。
      onModSuggestionDismiss?.();

      // If we're editing a queued message and the read-only chip has been deleted
      // (e.g. via backspace), exit edit mode. The remaining body text is kept.
      if (editingQueuedId && !target.querySelector(".queued-edit-chip")) {
        onCancelQueuedEdit?.();
      }

      // Debounce sending updated content to extension for persistence. The
      // sessionId is captured at keystroke time so a save landing after the pane
      // switched sessions still routes to the conversation it was typed in.
      const draftSession = sessionId;
      if (inputContentTimerRef.current) {
        clearTimeout(inputContentTimerRef.current);
      }
      // 上报的草稿走与发送正文同一套序列化，保留引用标签（`[@file:…]` 等）；
      // 用 innerText 会只剩标签的可见文字，回填后引用就失效了。
      const draft = serializeInputDraft(target, draftScopeKey);
      // 记下这份待发草稿，卸载时补发（见 pendingDraftRef 声明处）。定时器本身仍读
      // 实时 DOM：选中历史搜索、追加评论、预填提示词这些「立即上报」的路径会直接
      // 改写同一个节点，读实时值才不会用更旧的快照把它们盖回去。
      pendingDraftRef.current = { sessionId: draftSession, content: draft };
      inputContentTimerRef.current = setTimeout(() => {
        pendingDraftRef.current = null;
        vscode.postMessage({
          command: "updateInputContent",
          sessionId: draftSession,
          content: serializeInputDraft(target, draftScopeKey),
        });
        inputContentTimerRef.current = null;
      }, INPUT_DRAFT_DEBOUNCE_MS);

      // Debounced selection change detection (for @mention and /command)
      handleSelectionChange();
    },
    [
      handleSelectionChange,
      vscode,
      editingQueuedId,
      onCancelQueuedEdit,
      sessionId,
      draftScopeKey,
      isComposing,
      onModSuggestionDismiss,
      paneId,
    ],
  );

  // Handle IME composition events
  const handleCompositionStart = useCallback(() => {
    setIsComposing(true);
  }, []);

  const handleCompositionEnd = useCallback(() => {
    setIsComposing(false);
  }, []);

  // Image handling functions
  const createDataUrlFromBlob = useCallback((blob: Blob): Promise<string> => {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(reader.result as string);
      };
      reader.readAsDataURL(blob);
    });
  }, []);

  const handleImagePaste = useCallback(
    async (files: FileList) => {
      const imageFiles = Array.from(files).filter((file) =>
        file.type.startsWith("image/"),
      );

      // Images the model gateway would reject (empty payload, garbage bytes or
      // a format outside png/jpeg/gif/webp) are dropped here instead of being
      // sent and bounced back as `HTTP 400 ... unsupported image`; images whose
      // width or height exceeds the 2000px outbound budget come back
      // downsampled (spec: docs/specs/ui/image-pasting.md「发送前校验图片有效性」
      // 「粘贴时在本地把图片降到 2000 像素预算」).
      const rejectedMessages = new Set<string>();

      for (const file of imageFiles) {
        try {
          const validation = await validateImageFile(file);
          if (!validation.ok) {
            rejectedMessages.add(validation.message);
            continue;
          }

          // `validation.file` is the original pasted file unless it was
          // oversized, in which case it is the re-encoded copy.
          const dataUrl = await createDataUrlFromBlob(validation.file);

          // Insert inline tag for the image
          if (!textareaRef.current) continue;

          // Count existing images in the input to determine the next index
          const existingImageTags = textareaRef.current.querySelectorAll(
            '.context-tag-container[data-is-image="true"]',
          );
          const nextIndex = existingImageTags.length + 1;
          const displayName = `图片 ${nextIndex}`;

          const selection = window.getSelection();
          if (!selection || selection.rangeCount === 0) continue;

          const range = selection.getRangeAt(0);

          const tagSpan = document.createElement("span");
          tagSpan.className = "context-tag-container";
          tagSpan.contentEditable = "false";
          tagSpan.setAttribute("data-path", `pasted-image-${Date.now()}.png`);

          tagSpan.setAttribute("data-name", displayName);
          tagSpan.setAttribute("data-is-image", "true");
          tagSpan.setAttribute("data-image-url", dataUrl);
          tagSpan.innerText = `[image]`;

          const root = ReactDOM.createRoot(tagSpan);
          // 同步提交：下面紧接着派发的 `input` 事件会读 `innerText` 当镜像文本
          // （也随 `prompt.edit` 上报给插件）。渲染若晚一步提交，读到的是上面那句
          // 占位符 `[image]` —— 那段错误文本会被宿主原样回执，回执又据此把输入框
          // 按纯文本重建，图片标签连同字节一起消失（桌面端 1.7.0 的「粘贴截图后
          // 只剩 `[image]`」）。同步提交后，读到的就是标签的最终可见文本。
          flushSync(() => {
            root.render(
              <ContextTag
                name={displayName}
                path={`pasted-image-${Date.now()}.png`}
                isImage={true}
                onClick={() => handleImagePreview(dataUrl, displayName)}
              />,
            );
          });

          range.deleteContents();
          range.insertNode(tagSpan);

          // Insert a space after the tag
          const space = document.createTextNode(" ");
          range.setStartAfter(tagSpan);
          range.insertNode(space);
          range.setStartAfter(space);
          range.setEndAfter(space);
          selection.removeAllRanges();
          selection.addRange(range);

          // Trigger input event to update message state
          const inputEvent = new Event("input", { bubbles: true });
          textareaRef.current.dispatchEvent(inputEvent);
        } catch (error) {
          console.error("Failed to process image:", error);
        }
      }

      if (rejectedMessages.size > 0) {
        // Reuses the existing host-side error channel (VS Code/JetBrains
        // notification, desktop system message) — no new UI surface.
        vscode.postMessage({
          command: "showError",
          message: `已跳过无效图片：${[...rejectedMessages].join("；")}`,
        });
      }
    },
    [createDataUrlFromBlob, textareaRef, handleImagePreview, vscode],
  );

  // Paste event handler
  const handlePaste = useCallback(
    (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;

      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }

      if (files.length > 0) {
        event.preventDefault();
        const fileList = new DataTransfer();
        files.forEach((file) => fileList.items.add(file));
        void handleImagePaste(fileList.files);
      } else {
        // Handle text paste to avoid rich text styles
        const text = event.clipboardData?.getData("text/plain");
        if (text) {
          event.preventDefault();

          // Fallback to manual insertion as execCommand('insertText') is unreliable in some environments
          const selection = window.getSelection();
          if (selection && selection.rangeCount > 0) {
            const range = selection.getRangeAt(0);
            range.deleteContents();

            const textNode = document.createTextNode(text);
            range.insertNode(textNode);

            // Move cursor to the end of inserted text
            range.setStartAfter(textNode);
            range.setEndAfter(textNode);
            selection.removeAllRanges();
            selection.addRange(range);

            // Trigger input event manually to update React state
            const inputEvent = new Event("input", { bubbles: true });
            textareaRef.current?.dispatchEvent(inputEvent);
          }
        }
      }
    },
    [handleImagePaste],
  );

  // Add event listeners for paste only
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const pasteHandler = (e: ClipboardEvent) => handlePaste(e);

    textarea.addEventListener("paste", pasteHandler);

    return () => {
      textarea.removeEventListener("paste", pasteHandler);
    };
  }, [handlePaste]);

  // Cleanup timers on unmount. A pending draft is **flushed, not dropped**：打开
  // 设置页 / 点开会话看板 / 收起分屏都会卸载本 pane，重挂载的输入框只能靠宿主
  // 快照（setInitialState 的 inputContent）回填，落在防抖窗口里的最后一段输入
  // 不在这里补发就丢了（spec desktop-sessions.md「会话管理」场景 23）。
  useEffect(() => {
    return () => {
      const pending = pendingDraftRef.current;
      pendingDraftRef.current = null;
      if (pending) {
        vscode.postMessage({
          command: "updateInputContent",
          sessionId: pending.sessionId,
          content: pending.content,
        });
      }
      if (inputContentTimerRef.current) {
        clearTimeout(inputContentTimerRef.current);
      }
      if (selectionChangeTimerRef.current) {
        clearTimeout(selectionChangeTimerRef.current);
      }
    };
  }, [vscode]);

  // 参数提示只在「输入框里就这一条命令」时露出来，判据照 CC 桌面端的 decoration：
  // 命令前后都没有真实文本，**且命令后面已经有一段空白**——CC 把提示画在命令后那
  // 段空白之后，没有空白就不画（手打到全名、还没打空格的那一刻不显示），于是提示
  // 与命令之间天然留着间隔。
  //
  // 命令只在插入时记一份（`commandArgumentHint`）：关弹窗会清掉宿主下发的清单（那是
  // 按 `filterText` 过滤后的子集），留不住可反查的表。CLI 那边表是常驻的，所以它按
  // 内容反查；两端的**判据**是同一个。
  // 文案由 CSS 的 `::after { content: attr(… ) }` 画，不进 DOM。
  const visibleArgumentHint =
    commandArgumentHint &&
    /\s$/.test(message) &&
    message.trim() === `/${commandArgumentHint.command}`
      ? commandArgumentHint.hint
      : null;

  // 权限模式按钮：图标档（`.is-compact`）里只剩左边的模式图标，文案靠
  // `.permission-mode-label` 藏掉（裸文本节点 CSS 藏不掉，所以文案单独成 span）。
  const permTriggerButton = (
    <button
      type="button"
      ref={permMenuButtonRef}
      className={`permission-mode-select mode-${permissionMode || "default"}`}
      aria-label="权限模式"
      aria-haspopup="listbox"
      aria-expanded={permMenuOpen}
      disabled={disabled}
      onClick={() => {
        if (permMenu.open) {
          permMenu.closeMenu();
        } else {
          openPermissionModeMenu();
        }
      }}
    >
      {permissionModeIcon(permissionMode)}
      <span className="permission-mode-label">
        {permissionModeLabel(permissionMode)}
      </span>
      <PermCaretIcon className="permission-mode-caret" />
    </button>
  );

  return (
    <div className="input-container" data-testid="input-container">
      <div className="input-wrapper">
        {/* Single bordered box wrapping the text area and toolbar (设计稿 2237-5088).
            Focus turns the whole box's border red via :focus-within. */}
        <div className="input-content">
          {/* ContentEditable - full width */}
          <div
            ref={textareaRef}
            id="messageInput"
            className="message-input content-editable-input"
            contentEditable={!disabled}
            onInput={handleInput}
            onKeyDown={handleKeyDown}
            onSelect={handleSelectionChange}
            onClick={handleSelectionChange}
            onBlur={handleInputBlur}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            data-testid="message-input"
            data-argument-hint={visibleArgumentHint ?? undefined}
            // 建议摆着时让出 placeholder 那一行：暗字故意不进 DOM（与参数提示
            // 同一个理由），所以清空属性来让位，而不是叠两段灰字。
            data-placeholder={
              modSuggestion
                ? ""
                : (placeholder ??
                  "/快捷指令，@添加上下文，粘贴图片，Enter发送...")
            }
          />

          {/* 暗色建议（`prompt.suggest`，spec「输入框里的建议与焦点」）：按 Tab
              采纳才进草稿。`aria-hidden` + 不吃指针 —— 它是提议，不是内容，
              所以也不进 `innerText` / 草稿序列化 / 发送正文。 */}
          {modSuggestion && (
            <div
              className="mod-suggestion"
              data-testid="mod-suggestion"
              aria-hidden="true"
            >
              <span className="mod-suggestion-text">{modSuggestion.text}</span>
              <span className="mod-suggestion-hint">Tab</span>
            </div>
          )}

          {/* Buttons row */}
          <div className="input-buttons-row" ref={buttonsRowRef}>
            {/* Context actions ("+" add menu + "/" slash command), 4px gap per design */}
            <div className="context-actions">
              {/* "+" add menu (custom dropdown, expands upward) */}
              <div className="plus-menu-container" ref={plusMenuRef}>
                {/* 悬停提示（设计师 1026 评论：`button.toolbar-icon-button`
                    「缺少hover提示的地方都补上」）：底栏这两颗纯图标按钮原先
                    只有 aria-label，看不到可见提示。用既有 Tooltip（气泡向上，
                    桌面端 4px 间距），包裹层是 inline-flex 且 flex-shrink 0，
                    按钮盒与 4px 组内间距逐值不变。 */}
                {/* 1102 同族：`keyboardFocusOnly` —— 选中菜单项 / Esc 时
                    `useRovingMenu` 把焦点交还这颗按钮，鼠标用户会看到一个悬在
                    菜单原位、指针没进去过的气泡（拿不到 mouseleave）。 */}
                <Tooltip text="添加" position="top" keyboardFocusOnly>
                  <button
                    type="button"
                    ref={plusMenuButtonRef}
                    className="toolbar-icon-button"
                    aria-label="添加"
                    aria-haspopup="menu"
                    aria-expanded={plusMenu.open}
                    disabled={disabled}
                    onClick={() => {
                      if (plusMenu.open) {
                        plusMenu.closeMenu();
                      } else {
                        // Focus moves to the first item so Enter/Space
                        // activate and Escape returns to this button.
                        plusMenu.openMenu();
                      }
                    }}
                  >
                    {/* 桌面端换设计师给的 32 画板矢量（DesktopComposerPlusIcon），
                        画板按 32 css px 显示 ⇒ 图标盒 32 盖满按钮、墨迹仍是 11px；
                        插件端保持旧 PlusIcon。按钮盒与 Tooltip 都不变。 */}
                    {isDesktopHost() ? (
                      <DesktopComposerPlusIcon className="toolbar-icon toolbar-icon-32" />
                    ) : (
                      <PlusIcon className="toolbar-icon" />
                    )}
                  </button>
                </Tooltip>
                {plusMenu.open && (
                  <ul className="plus-menu" role="menu">
                    {plusMenuItems.map((item, i) => (
                      <li
                        key={item.label}
                        role="menuitem"
                        className="plus-menu-item"
                        {...plusMenu.getItemProps(i)}
                      >
                        {item.label}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* "/" slash command button */}
              <Tooltip text="快捷指令" position="top">
                <button
                  type="button"
                  className="toolbar-icon-button"
                  aria-label="快捷指令"
                  disabled={disabled}
                  onClick={handleSlashButtonClick}
                >
                  {isDesktopHost() ? (
                    <DesktopComposerSlashIcon className="toolbar-icon toolbar-icon-32" />
                  ) : (
                    <SlashBoxIcon className="toolbar-icon" />
                  )}
                </button>
              </Tooltip>
            </div>

            {/* 模型选择器：底栏左侧，紧跟 + / / 之后（spec ui/model-selection.md
                「输入卡片底栏切换模型」）。候选清单由宿主下发，空清单时不渲染。 */}
            {models && models.length > 0 && onSelectModel && (
              <ModelPicker
                models={models}
                currentModel={currentModel}
                disabled={disabled}
                compact={compactRow}
                onSelect={onSelectModel}
              />
            )}

            {/* Left side - Permission Mode Select (custom dropdown, expands upward) */}
            <div className="button-spacer" />

            {/* 插件贴在输入框那行的提示（`PromptHint` 站点，spec「`PromptHint`：
                输入框那行提示」）：底栏右端、用量环左侧，单行省略。没有 mod 说话
                时什么都不渲染 —— 这一行不留空位。`title` 带全文：省略号之后用户
                仍能看到 mod 到底说了什么。 */}
            {modHint ? (
              <span
                className="mod-prompt-hint"
                data-testid="mod-prompt-hint"
                title={modHint}
              >
                {modHint}
              </span>
            ) : null}

            {/* Context-usage indicator. Hidden on the welcome composer in
                  either flavor: desktop signals that via workdirSelector being
                  present, plugin hosts via ChatApp withholding showContextUsage
                  when no visible messages yet (spec 场景 3).

                  No usage to show ⇒ render nothing at all (no ring, no number,
                  no placeholder in the toolbar): 0% is meaningless to display
                  and undefined means the host has not pushed usage yet
                  (designer 0916, 先「为 0 时整个都不显示」再「未知时也整块
                  隐藏」——后者偏离 spec 场景 4 的「空圆环」，规格待回写).
                  Hence the ring always carries a known, non-zero percentage.

                  ⚠️ MERGE-TIME REVIEW（合并前请开发确认，2026-09-16 设计师裁决）:
                  the 「宿主尚未推送用量 → 显示空圆环」requirement in
                  docs/specs/desktop/desktop-settings.md 场景 4
                  (line ~77) is intentionally NOT implemented — the indicator is
                  now unmounted in that state, same as 0%. Either update/remove
                  that 场景 or ask us to restore the empty ring. Note 场景 4's
                  other half still holds: no empty tooltip bubble (the Tooltip
                  is no longer rendered at all when usage is unknown).

                  Hovering pops the context-usage tooltip naming the number
                  (spec 场景 1); clicking the ring opens the `/context`
                  breakdown popover anchored to it (spec
                  commands/context-command.md 场景 1, CC 的
                  ChatContextRingPopoverBody 同形态). Compression itself stays
                  on /compact and auto compaction — the ring is a trigger, not
                  a compress action. */}
            {!workdirSelector && showContextUsage && !!contextUsagePct && (
              <Tooltip text={contextUsageLabel} position="top">
                <button
                  type="button"
                  ref={contextRingRef}
                  className="compress-context-button"
                  aria-label={contextUsageLabel}
                  aria-haspopup="dialog"
                  aria-expanded={!!contextPanelOpen}
                  onClick={onOpenContextPanel}
                >
                  <svg
                    className="compress-context-ring"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    {/* Track = full ring（设计师 0916：「100% 时应该是进度沾满，
                        而不是半圈轨道」——原先是左半环 path，进度一旦超过 50%
                        就长到没有轨道的位置（64% 时弧长 32.17 > 轨道 25.14））。 */}
                    <circle
                      className="compress-context-ring-track"
                      cx="12"
                      cy="12"
                      r="8"
                    />
                    <circle
                      className="compress-context-ring-fill"
                      cx="12"
                      cy="12"
                      r="8"
                      strokeDasharray={`${
                        (ringCircumference * contextUsagePct) / 100
                      } ${ringCircumference}`}
                      // Mirror the circle so its stroke sweeps
                      // counter-clockwise from 3 o'clock like the designer's.
                      transform="scale(-1, 1) translate(-24, 0)"
                    />
                  </svg>
                  <span className="compress-context-pct">
                    {contextUsagePct}%
                  </span>
                </button>
              </Tooltip>
            )}

            <div className="permission-mode-container" ref={permMenuRef}>
              {/* 图标档只剩盾牌，含义不直观 → 挂可见气泡；文字档不包（保持零位移） */}
              {compactRow ? (
                <Tooltip
                  text={`权限：${permissionModeLabel(permissionMode)}`}
                  position="top"
                  keyboardFocusOnly
                >
                  {permTriggerButton}
                </Tooltip>
              ) : (
                permTriggerButton
              )}
              {permMenuOpen && (
                <ul className="permission-mode-menu" role="listbox">
                  {PERMISSION_MODES.map((m, i) => (
                    <li
                      key={m.value}
                      role="option"
                      data-value={m.value}
                      aria-selected={m.value === (permissionMode || "default")}
                      className={`permission-mode-item mode-${m.value}${m.value === (permissionMode || "default") ? " selected" : ""}`}
                      {...permMenu.getItemProps(i)}
                    >
                      {permissionModeIcon(m.value)}
                      {m.label}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {isStreaming ? (
              <Tooltip text="停止" position="top">
                <button
                  className="abort-button ai-abort-btn"
                  id="abortButton"
                  onClick={onAbortMessage}
                  data-testid="abort-btn"
                  aria-label="停止"
                >
                  <span className="abort-glyph" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip text="发送" position="top">
                <button
                  id="sendButton"
                  className="send-button ai-send-btn"
                  onClick={handleSend}
                  disabled={
                    disabled || (!message.trim() && attachedImages.length === 0)
                  }
                  data-testid="send-btn"
                  aria-label="发送"
                >
                  <SendArrowIcon className="ai-send-icon" />
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        {/* Desktop host, new-session state: context bar BELOW the toolbar
              (prototype welcome composer). Figma 13439-9245: an independent
              strip OUTSIDE the card (overlaps card bottom by 18px, no radius,
              own shadow), not a card footer. Its dropdown still expands
              upward. */}
        {workdirSelector && (
          <div className="input-workdir-row" data-testid="input-workdir-row">
            {workdirSelector}
          </div>
        )}

        {/* File Suggestion Dropdown */}
        <FileSuggestionDropdown
          suggestions={allSuggestions}
          isVisible={
            !!(
              atMention.isActive &&
              (allSuggestions.length > 0 || isLoadingSuggestions)
            )
          }
          selectedIndex={selectedIndex}
          onSelect={handleFileSelect}
          onClose={closeDropdown}
          position={dropdownPosition}
          filterText={atMention.filterText}
          isLoading={isLoadingSuggestions}
        />

        {/* 指令弹窗 */}
        <SlashCommandsPopup
          commands={slashCommands}
          isVisible={slashCommand.isActive && slashCommands.length > 0}
          selectedIndex={selectedSlashIndex}
          onSelect={handleSlashCommandSelect}
          onClose={closeSlashCommandPopup}
          position={slashPopupPosition}
        />

        {/* 历史记录搜索弹窗 */}
        <HistorySearchPopup
          isVisible={isHistorySearchVisible}
          onSelect={handleHistorySelect}
          onClose={closeHistorySearch}
          position={historyPopupPosition}
          vscode={vscode}
        />

        {/* /rewind 检查点弹窗，与历史记录弹窗共用 .input-wrapper 定位上下文 */}
        {rewindPopup}

        {/* /btw 旁路提问面板，锚定 .input-wrapper 顶部 */}
        {btwPopup}
      </div>
    </div>
  );
});
MessageInput.displayName = "MessageInput";
