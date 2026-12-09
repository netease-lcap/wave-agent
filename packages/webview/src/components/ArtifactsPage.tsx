import React, {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArtifactsIcon,
  FileCodeIcon,
  MoreIcon,
  QueueEditIcon,
  RefreshIcon,
  SearchIcon,
  SidebarExpandIcon,
} from "./HeaderIcons";
import { SettingsSelect } from "./SettingsSelect";
import { Tooltip } from "./Tooltip";
import { ToastGlyph } from "./ToastStack";
import { useHostMessage } from "../utils/useHostMessage";
import { useRovingMenu } from "../utils/useRovingMenu";
import { useClickOutside } from "../utils/useClickOutside";
import { useAnchoredMenuStyle } from "../utils/anchoredMenu";
import { createPortal } from "react-dom";
import type {
  ArtifactGalleryItem,
  ArtifactMemberCandidate,
  ArtifactShareMode,
  ArtifactVersionOption,
} from "wave-webview-fixtures";
import "../styles/ArtifactsPage.css";
// 顶栏沿用整页壳类（`desktop-page-*`），与插件市场页同一段让位机制。
import "../styles/DesktopPage.css";

/**
 * 创作集（Artifacts 画廊）整页 —— desktop 独有、账号级。
 *
 * 形态与「插件市场」同源：替换 pane 行、保留侧栏、自带返回。数据全部经宿主
 * （主进程 → CLI 进程 RPC）取，webview 不直连网络，本页不写任何本机存储。
 *
 * 规格：docs/specs/desktop/desktop-artifacts.md。
 */

/** 新建模板（需求文档 v1.19 第二节的七张卡片，逐字保留提示词）。 */
const NEW_TEMPLATES: Array<{ id: string; name: string; prompt: string }> = [
  {
    id: "hifi",
    name: "高保真原型",
    prompt:
      "帮我做一个高保真原型：产品是【一句话说明】，面向【目标用户】，需要覆盖【关键页面和主流程】，视觉风格参考【参考产品或风格】，页面之间可以点击走查。",
  },
  {
    id: "game",
    name: "网页小游戏",
    prompt:
      "帮我做一个网页小游戏：玩法是【核心玩法一句话】，操作方式是【键盘/鼠标/触屏】，难度【简单/中等/挑战】，美术风格【像素/扁平/手绘】，并记录本地最高分。",
  },
  {
    id: "tool",
    name: "效率工具",
    prompt:
      "帮我做一个效率工具：它帮我解决【要解决的问题】，输入是【输入内容】，输出是【期望结果】，希望包含【必备功能】，界面风格【简洁/活泼】。",
  },
  {
    id: "landing",
    name: "运营活动页",
    prompt:
      "帮我做一个运营活动落地页：活动是【活动主题】，面向【目标人群】，希望用户完成【核心动作】，需要包含【活动介绍/规则/奖品/参与入口】，主色是【主视觉色】。",
  },
  {
    id: "doc",
    name: "文档和模板",
    prompt:
      "帮我写一份【文档或模板】：主题是【主题】，读者是【读者与使用场景】，需要包含【章节或字段】，篇幅【一页/多节】，输出为【Markdown/表格】。",
  },
  {
    id: "demo",
    name: "演示与教学",
    prompt:
      "帮我做一份演示与教学页面：主题是【主题】，面向【听众】，分【几个】章节，每章包含讲解要点和示例，形式是【分步教程/交互讲解/幻灯片】。",
  },
  {
    id: "scratch",
    name: "从零开始",
    prompt:
      "我想做【一句话描述】，它要解决【要解决的问题】，给【谁】用，希望包含【必备功能或想要的样子】，风格偏【】。",
  },
];

/**
 * 模板提示词统一追加的收尾口径（spec desktop/desktop-artifacts.md「模板新建直达
 * 对话页」场景 3）：先本地出稿，之后每轮生成结束都在「继续调整」与「发布为
 * 创作（artifact）」之间征求用户意见——七张卡共用一句，避免逐条散写后口径漂移。
 */
const PUBLISH_AFTER_REVIEW =
  "先在本地做好；每次生成结束后，都给我「继续调整」和「发布为创作（artifact）」两个选项让我选：选「继续调整」就按我的意见改，选「发布为创作（artifact）」才发布，不要自己直接发布。";

/** 创作名上限（spec「重命名创作」场景 6）：与发布时的标题口径一致。 */
const ARTIFACT_TITLE_MAX = 60;

/**
 * 重命名的**原型期提交占位**：服务端还没有改标题接口（spec「外部依赖」第 8 条），
 * 所以这里既不读也不发任何东西，只把「异步」这件事先摆进状态机——接口到位后，
 * 把 `commitRenamePlaceholder` 换成「发宿主命令 + 等回执」即可，`saving` / 失败重试
 * 两条分支不用重写。
 *
 * `mode` 只给测试用：产品路径永远是 `"ok"`（resolve）。导出是为了让用例能确定性地
 * 演练「保存中」与「保存失败」—— 否则这两条分支没有任何可达入口。接口接上时连同
 * 这个导出一起删。
 */
export const renamePlaceholderSink: { mode: "ok" | "pending" | "fail" } = {
  mode: "ok",
};

function commitRenamePlaceholder(): Promise<void> {
  if (renamePlaceholderSink.mode === "pending") {
    return new Promise<void>(() => {});
  }
  if (renamePlaceholderSink.mode === "fail") {
    return Promise.reject(new Error("网络错误，请重试"));
  }
  return Promise.resolve();
}

function nextRequestId(): string {
  return `artifact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 时间列：服务端给 ISO 串，列表按本地 `YYYY-MM-DD HH:mm` 展示。 */
function formatTime(raw: string | undefined): string {
  if (!raw) return "—";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, "0");
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  // 同一年不写年份：这一列在窄窗口里只有约 90px，带年份会被省略号吃掉。
  return date.getFullYear() === new Date().getFullYear()
    ? `${monthDay} ${clock}`
    : `${date.getFullYear()}-${monthDay} ${clock}`;
}

function timeValue(raw: string | undefined): number {
  if (!raw) return 0;
  const t = new Date(raw).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * 「分享给」列的文案（spec 场景 4）：
 * - 自有行：仅自己 / 企业成员 / 团队成员 + 最多两位账号（余下省略，`title` 给全）
 * - 共享行：`—`（范围由对方管理）
 */
function shareCell(item: ArtifactGalleryItem): { text: string; title: string } {
  if (item.rel === "shared") return { text: "—", title: "" };
  const mode = item.shareMode;
  if (mode === undefined) return { text: "—", title: "未知" };
  if (mode === "owner") return { text: "仅自己", title: "仅自己" };
  if (mode === "org") return { text: "企业成员", title: "企业成员" };
  const emails = item.sharedEmails ?? [];
  if (emails.length === 0) return { text: "团队成员", title: "团队成员" };
  const shown = emails.slice(0, 2).join("、");
  const text =
    emails.length > 2
      ? `团队成员：${shown} 等 ${emails.length} 人`
      : `团队成员：${shown}`;
  return { text, title: emails.join("、") };
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Electron 里 file:// 页面的 clipboard API 偶发不可用，退回旧式选区复制。
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

/**
 * 搜索框 + 清除按钮（PM 缺陷 3500400967563520「搜索框内没有清除按钮」）。
 *
 * 列表搜索与分享弹层的成员搜索都走这一个形态：有内容时右侧出现 ×，点击清空
 * 并把焦点交还输入框（清空后再输入不用重新点一次框）。
 */
const SearchField: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testId: string;
  clearTestId: string;
}> = ({ value, onChange, placeholder, testId, clearTestId }) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <span className="artifacts-search-field">
      {/* 1030 评论（锚点 `input.artifacts-search`）：「这里也统一一下，加个搜索
          图标」→ 用与侧栏搜索框 / 面板工具条同一颗 Figma 放大镜（16px、2 级
          字色），绝对定位在框内左侧，点击穿透到输入框，文字起始位右移到 30。 */}
      <SearchIcon className="artifacts-search-icon" />
      <input
        ref={inputRef}
        className="artifacts-search"
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        data-testid={testId}
        aria-label={placeholder}
      />
      {value !== "" && (
        <button
          type="button"
          className="artifacts-search-clear"
          data-testid={clearTestId}
          aria-label="清除搜索"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
        >
          <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
            <path
              d="M2.6 2.6 L9.4 9.4 M9.4 2.6 L2.6 9.4"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              fill="none"
            />
          </svg>
        </button>
      )}
    </span>
  );
};

/**
 * 16×16 勾选指示器（contract：skill `references/common-components.md`
 * §Choice controls「Desktop Radio and Checkbox」）。原生 input 留在 DOM 里负责
 * 语义与键盘，视觉由这一个 span 画：方框几何/描边色在 `.artifacts-checkbox-indicator`
 * 里，选中态与焦点态按各自父级（成员行 / 表格多选格）各写一条。
 *
 * 设计师 2026-10-23「创作集表格的批量多选可以开始改」——表格的全选与行选从原生
 * 控件换成这一套，矢量只有这一份（勾的路径 M4 8 L6.75 10.75 L12 5.5，线宽
 * Light 1.7 / Dark 2.1 由 CSS 给）。
 */
const CheckIndicator: React.FC = () => (
  <span className="artifacts-checkbox-indicator" aria-hidden="true">
    <svg viewBox="0 0 16 16" fill="none">
      <path
        d="M4 8 L6.75 10.75 L12 5.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  </span>
);

export interface ArtifactsPageProps {
  /** 返回当前会话（顶栏返回钮；与再次点击侧栏入口等价）。 */
  onBack: () => void;
  /** 侧栏已收起：顶栏补「展开侧栏」入口与分割线（插件市场同款）。 */
  collapsed?: boolean;
  onExpandSidebar?: () => void;
  /** macOS 隐藏标题栏 + 侧栏收起 + 非全屏：顶栏最左端让出红绿灯区。 */
  macTrafficSpacer?: boolean;
  vscode?: { postMessage: (msg: unknown) => void };
  /** artifact 分享链接的前缀（`${serverUrl}/code/artifact/{slug}`）。 */
  serverUrl?: string;
  onLogin?: () => void;
  /** 选完模板：新建一条会话并把提示词预填进输入框（由宿主完成建会话）。 */
  onNewFromTemplate: (prompt: string) => void;
}

type DefaultTab = "mine" | "shared";

interface ConfirmState {
  kind: "delete";
  slug: string;
  title: string;
}

/** 操作列收起后弹出的菜单：复用会话行皮肤（`.desktop-session-menu*`），
 * `fixed` 定位避开表格的 `overflow` 裁剪。 */
const RowActionsMenu: React.FC<{
  anchorRect: DOMRect;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  items: Array<{
    key: string;
    label: string;
    testId: string;
    run: () => void;
    /** 在该项上方插一条分割线（不算菜单项，不参与 ↑↓ 走查与索引）。 */
    separatorBefore?: boolean;
  }>;
  testId: string;
  onClose: () => void;
  /** 面板宽：表格操作列 148（短动作），契约标准面板菜单 200。 */
  width?: number;
  /** 菜单顶部的说明行（只读提示，不算菜单项、不参与 ↑↓ 走查）。 */
  header?: string;
}> = ({
  anchorRect,
  triggerRef,
  items,
  testId,
  onClose,
  width = 148,
  header,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const { getItemProps } = useRovingMenu(menuRef, {
    itemSelector: ".desktop-session-menu-item",
    itemCount: items.length,
    triggerRef,
    closeOnActivate: true,
    onRequestClose: onClose,
    onActivate: (i) => items[i]?.run(),
  });
  useClickOutside({ refs: [menuRef], onClickOutside: onClose });

  // 操作列贴着表格右缘：菜单与「⋯」左对齐向下展开（右对齐会往左压住「分享给」列），
  // 再按视口夹一次，保证不越界；纵向「下 → 翻上 → 夹取并内部滚动」与会话行菜单
  // 同一份实现。
  const menuWidth = width;
  const { style: menuStyle, attachRef: menuAttachRef } = useAnchoredMenuStyle(
    menuRef,
    anchorRect,
    menuWidth,
    "left",
  );
  // 必须挂到 body：操作列是 `position: sticky` + `z-index: 1` 的单元格，
  // 菜单若留在单元格内部，会被后面几行同样带背景的 sticky 单元格盖住
  // （浅色档实测只露出白框、文字全被压掉）。
  return createPortal(
    <div
      ref={menuAttachRef}
      className="desktop-session-menu"
      role="menu"
      style={menuStyle}
      data-testid={testId}
    >
      {header && (
        <div
          className="desktop-session-menu-header"
          role="presentation"
          data-testid={`${testId}-header`}
        >
          {header}
        </div>
      )}
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {item.separatorBefore && (
            <div
              className="desktop-session-menu-separator"
              aria-hidden="true"
              data-testid={`${item.testId}-separator`}
            />
          )}
          <div
            className="desktop-session-menu-item"
            role="menuitem"
            {...getItemProps(index)}
            data-testid={item.testId}
          >
            <span>{item.label}</span>
          </div>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
};

/** 量宽镜像用的固定文案（= 操作列可能出现的最长组合）。 */
const MEASURE_LABELS = ["复制链接", "在浏览器中打开", "分享", "删除"];

/**
 * 表格操作列：宽窗口里三颗文字按钮并排；列放不下时收成一颗「⋯」，
 * 点开后把同样的动作放进下拉菜单（1023 评论：「在操作不能完整显示时，
 * 希望展示三个点的图标，然后点开后下拉显示全部的操作」）。
 *
 * 判定不写阈值常量：单元格里放一段 `width: max-content` + `visibility: hidden`
 * 的同字号镜像（`aria-hidden`，用 span 而非 button ⇒ 不进焦点链），拿它的
 * `offsetWidth` 与单元格内容盒宽度比 —— 这正是浏览器会不会挤掉一颗的判据，
 * 字号、缩放、列宽怎么变都跟着走。窗口尺寸变化由 `ResizeObserver` 触发重算。
 */
const RowActions: React.FC<{
  slug: string;
  onCopy: () => void;
  onOpen: () => void;
  onShare?: () => void;
  onDelete?: () => void;
}> = ({ slug, onCopy, onOpen, onShare, onDelete }) => {
  const cellRef = useRef<HTMLTableCellElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [compact, setCompact] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  const actions = useMemo(
    () => [
      {
        key: "copy",
        label: "复制链接",
        testId: `artifacts-copy-${slug}`,
        run: onCopy,
      },
      {
        key: "open",
        label: "在浏览器中打开",
        testId: `artifacts-browser-${slug}`,
        run: onOpen,
      },
      ...(onShare
        ? [
            {
              key: "share",
              label: "分享",
              testId: `artifacts-share-${slug}`,
              run: onShare,
            },
          ]
        : []),
      // 删除放最后：它是唯一不可逆的动作，位置与其余几颗拉开、
      // 收起时也是下拉菜单的最后一项（不会落在「分享」上面误点）。
      ...(onDelete
        ? [
            {
              key: "delete",
              label: "删除",
              testId: `artifacts-delete-${slug}`,
              run: onDelete,
            },
          ]
        : []),
    ],
    [slug, onCopy, onOpen, onShare, onDelete],
  );

  useLayoutEffect(() => {
    const cell = cellRef.current;
    const measure = measureRef.current;
    if (!cell || !measure) return;
    const check = () => {
      // 还没量到宽度时（首帧、面板处于隐藏态，clientWidth 为 0）不做判定 —— 按
      // 「放得下」渲染原样三颗按钮，等 ResizeObserver 报出真实宽度再决定要不要
      // 把动作收进菜单。
      if (!cell.clientWidth) {
        setCompact(false);
        return;
      }
      const cs = getComputedStyle(cell);
      const available =
        cell.clientWidth -
        parseFloat(cs.paddingLeft || "0") -
        parseFloat(cs.paddingRight || "0");
      setCompact(measure.offsetWidth > available + 0.5);
    };
    check();
    // 首帧可能早于样式表/字体落地（那时镜像宽 0 ⇒ 误判成「放得下」）：补一帧、
    // 等字体就绪、并同时观察镜像本身，任一时刻量到真实宽度都会重判一次。
    const raf = requestAnimationFrame(check);
    document.fonts?.ready.then(check).catch(() => {});
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    observer?.observe(cell);
    observer?.observe(measure);
    window.addEventListener("resize", check);
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [actions.length]);

  return (
    <td className="artifacts-col-actions" ref={cellRef}>
      {/* 量宽镜像：与按钮同字号同内衬，`aria-hidden` 且不是 button ⇒ 不参与键盘。
          固定按「四颗都在」量（含只在我发布的出现的「分享」「删除」）——同一列的
          所有行共用一个列宽，按最长那行判定，整列要么全并排、要么全收成「⋯」，
          不会一行四颗、另一行三点。 */}
      <span
        ref={measureRef}
        className="artifacts-actions-measure"
        aria-hidden="true"
      >
        {MEASURE_LABELS.map((label) => (
          <span key={label} className="artifacts-icon-btn">
            {label}
          </span>
        ))}
      </span>
      {compact ? (
        <>
          <button
            type="button"
            ref={triggerRef}
            className="artifacts-actions-more"
            title="更多操作"
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={anchor ? true : undefined}
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              setAnchor((prev) => (prev ? null : rect));
            }}
            data-testid={`artifacts-more-${slug}`}
          >
            <MoreIcon className="artifacts-actions-more-icon" />
          </button>
          {anchor && (
            <RowActionsMenu
              anchorRect={anchor}
              triggerRef={triggerRef}
              items={actions}
              testId={`artifacts-actions-menu-${slug}`}
              onClose={() => setAnchor(null)}
            />
          )}
        </>
      ) : (
        actions.map((action) => (
          <button
            key={action.key}
            type="button"
            className="artifacts-icon-btn"
            onClick={action.run}
            data-testid={action.testId}
          >
            {action.label}
          </button>
        ))
      )}
    </td>
  );
};

export const ArtifactsPage: React.FC<ArtifactsPageProps> = ({
  onBack,
  collapsed = false,
  onExpandSidebar,
  macTrafficSpacer = false,
  vscode,
  serverUrl,
  onLogin,
  onNewFromTemplate,
}) => {
  const postMessage = useCallback(
    (message: unknown) => vscode?.postMessage(message),
    [vscode],
  );

  const [items, setItems] = useState<ArtifactGalleryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  /**
   * 文件名行内重命名（设计师 2026-11-11）。
   *
   * 服务端目前只有发布时能写标题，没有单独的改标题接口（`PATCH /api/frame/{slug}`
   * 还不存在，见 docs/specs/desktop/desktop-artifacts.md「外部依赖」第 8 条）。
   * 这一版是**交互原型**：只改本页 state，刷新即还原；走的是异步状态机
   * （`saving` + 失败重试），接口到位后把 `commitRenamePlaceholder` 换成宿主命令即可，
   * 入口与校验规则不用动。
   */
  const [renaming, setRenaming] = useState<{
    slug: string;
    draft: string;
    /** 进入编辑态时的原名字，用来判断「有没有真的改」。 */
    original: string;
    error: string | null;
    /** 提交中：输入框禁用、只显示进行中态，重复回车不再发第二次。 */
    saving: boolean;
  } | null>(null);
  // Esc 关掉输入框时也会触发一次 blur，用它区分「主动取消」与「失焦保存」。
  const renameCanceledRef = useRef(false);
  // 提交序号：Esc / 换一行编辑都会 +1，让在途那次提交的结果作废（不写回列表、
  // 不吃掉用户后来的输入）。
  const renameRequestRef = useRef(0);

  const [defaultTab, setDefaultTab] = useState<DefaultTab>("mine");
  const [search, setSearch] = useState("");

  const [shareSlug, setShareSlug] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  // 页面内轻提示（复制链接 / 创作已删除…）。设计师 2026-10-23 预览评论：
  // 「复制链接成功的提示应该出现在顶部用绿色的成功提示」⇒ 位置改顶部居中、
  // 成功走 --cc-color-success(+soft)、失败走 danger，并按 skill「不得只靠颜色」
  // 前置 16px 语义图标（与全局 `.toast-stack--top` 同一枚矢量）。
  const [toast, setToast] = useState<{
    message: string;
    type: "success" | "error";
  } | null>(null);
  // toast 水平居中于**本页**（= 右侧主区）而不是视口：桌面侧栏 260px 固定，
  // 视口中心会比主区中心左 130px（实测主区 x=260 / w=1180 ⇒ 中心 850）。
  // 量不到时回退 CSS 的 left:50%（视口中心）。
  const [toastCenterMeasured, setToastCenterMeasured] = useState<number | null>(
    null,
  );
  const pageRef = useRef<HTMLDivElement>(null);

  const listRequestRef = useRef<string | null>(null);
  /** 当前这次列表请求是否来自手动刷新（用于回包后给「刷新成功」提示）。 */
  const refreshRequestRef = useRef(false);
  const deleteRequestRef = useRef<string | null>(null);
  // 回包时要用标题拼轻提示（「已删除「{标题}」」），slug 用来就地把行移除。
  const deleteTargetRef = useRef<{ slug: string; title: string } | null>(null);
  // 页签条：方向键漫游要在这里面找 `.artifacts-tab`。
  const tabsStripRef = useRef<HTMLDivElement>(null);
  // 登录态（null = 还没收到过）。只用来识别「未登录 → 已登录 / 已登录 → 未登录」
  // 这两个翻转：列表是账号级数据，翻转时必须重取，否则页面会一直停在
  // 打开那一刻的结果上（PM 缺陷 3500345467492608）。
  const authAuthedRef = useRef<boolean | null>(null);
  // useHostMessage 的处理器只在挂载时注册一次（经 latest ref 读最新闭包），
  // 删除回包要调用的 handleDeleted 在其后定义 —— 经 ref 取。
  const handleDeletedRef = useRef<(slug: string) => void>(() => {});

  const showToast = useCallback(
    (message: string, type: "success" | "error" = "success") => {
      setToast({ message, type });
    },
    [],
  );

  // 方向键在页签之间移动焦点（设计师 2026-11-13「对齐」，参照预览面板页签的
  // roving tabindex：整组只留一个 Tab 停靠点，←/→ 串成一条）。这里只挪焦点、
  // 不顺手切换 —— 切换交给 Enter/Space 由 button 自身的 click 完成，和鼠标点
  // 一下等价；焦点落到被裁掉的那颗时浏览器会把它滚进视野。
  const handleTabsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const strip = tabsStripRef.current;
    if (!strip) return;
    const tabs = Array.from(
      strip.querySelectorAll<HTMLElement>(".artifacts-tab"),
    );
    if (tabs.length === 0) return;
    const cur = tabs.findIndex((el) => el.tabIndex === 0);
    // 当前位置优先看焦点：roving 让「Tab 停靠点」始终在选中的那颗上，光按 ←/→
    // 移动焦点并不改变选中 ⇒ 只按 tabIndex 找锚点会一直算回同一颗、第二次按就卡住。
    const focusedAt = tabs.indexOf(document.activeElement as HTMLElement);
    const index = focusedAt !== -1 ? focusedAt : cur === -1 ? 0 : cur;
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : (index - 1 + tabs.length) % tabs.length;
    tabs[next].focus();
    // 脚本 focus() 不会替你把元素滚进视野（浏览器只对「用户直接操作」那次做），
    // 所以显式补一次 nearest —— 与自动滚动那条 effect 的语义一致。
    tabs[next].scrollIntoView({ block: "nearest", inline: "nearest" });
    event.preventDefault();
  };

  // 定位：toast 出现时量一次本页中心（layout effect ⇒ 在首次绘制前落定，
  // 不会先闪在视口中心）。
  useLayoutEffect(() => {
    if (!toast) return;
    const el = pageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setToastCenterMeasured(Math.round(rect.left + rect.width / 2));
  }, [toast]);

  // 没有 toast 时恒为 null（= CSS 回退到视口中心），不必靠 effect 清掉。
  const toastCenterX = toast ? toastCenterMeasured : null;

  useEffect(() => {
    if (toast === null) return;
    const timer = window.setTimeout(() => setToast(null), 2200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const requestList = useCallback(
    (isRefresh = false) => {
      const requestId = nextRequestId();
      listRequestRef.current = requestId;
      refreshRequestRef.current = isRefresh;
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      postMessage({ command: "desktopArtifactsList", requestId });
    },
    [postMessage],
  );

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- 这条调用路径上 requestList(isRefresh=false) 写的 loading=true / error=null 与 state 初值相同（dispatch 期同值 bailout、不调度渲染）；规则做了保守假设
    requestList();
  }, [requestList]);

  useHostMessage((message) => {
    const data = message as { command?: string; requestId?: string };
    switch (data.command) {
      case "desktopArtifactsList": {
        if (data.requestId !== listRequestRef.current) return;
        const payload = message as {
          items?: ArtifactGalleryItem[];
          error?: string;
          authRequired?: boolean;
        };
        setLoading(false);
        setRefreshing(false);
        if (payload.authRequired) {
          // 失败分支把刷新标记清掉：下一次（非刷新）成功回包不该再提示。
          refreshRequestRef.current = false;
          setAuthRequired(true);
          setError(null);
          return;
        }
        setAuthRequired(false);
        if (payload.error) {
          // 已渲染的数据不清空（spec 场景 7）：只给出错误与重试。
          refreshRequestRef.current = false;
          setError(payload.error);
          return;
        }
        setError(null);
        setItems(payload.items ?? []);
        // 手动刷新成功后在页面顶部给一条轻提示（设计师 2026-11-06）：
        // 列表原地重排、没有别的可见反馈，不给提示会以为没点上。首次加载、
        // 登录态翻转等非手动刷新不提示。
        if (refreshRequestRef.current) showToast("刷新成功");
        refreshRequestRef.current = false;
        return;
      }
      case "desktopArtifactDelete": {
        if (data.requestId !== deleteRequestRef.current) return;
        const payload = message as { ok?: boolean; error?: string };
        const target = deleteTargetRef.current;
        deleteRequestRef.current = null;
        deleteTargetRef.current = null;
        if (payload.ok) {
          if (target) {
            handleDeletedRef.current(target.slug);
            showToast(`已删除「${target.title}」`);
          }
        } else {
          showToast(payload.error ?? "删除失败", "error");
        }
        return;
      }
      // 登录成功：列表按账号存，立刻重取一次。用户从空态里的「去登录」
      // 回来后必须直接看到自己的创作集，而不是继续停在「请先登录后再查看创作集」
      // （PM 缺陷 3500345467492608）。`loginResponse` 是确定性信号；这里同时把
      // 登录态 ref 置为 true，下面 desktopAccountInfo 那一支就不会再取一遍。
      case "loginResponse": {
        if ((message as { success?: boolean }).success) {
          authAuthedRef.current = true;
          requestList();
        }
        return;
      }
      // 登录态翻转（换账号 / 登出 / token 失效）：窗口级广播，无 paneId。
      case "desktopAccountInfo": {
        const authed = Boolean(
          (message as { isAuthenticated?: boolean }).isAuthenticated,
        );
        const was = authAuthedRef.current;
        authAuthedRef.current = authed;
        if (authed && was === false) {
          requestList();

          return;
        }
        if (!authed && was === true) {
          // 登出或换账号：先清掉上一个账号的数据，别让它留在页面上。
          setItems([]);
          setAuthRequired(true);
        }
        return;
      }
      default:
        return;
    }
  });

  // ── 派生数据 ────────────────────────────────────────────────────────────

  const scopeItems = useMemo(() => {
    const inScope = items.filter((item) => item.rel === defaultTab);
    const keyword = search.trim().toLowerCase();
    const filtered = keyword
      ? inScope.filter((item) => item.title.toLowerCase().includes(keyword))
      : inScope;
    return [...filtered].sort((a, b) => {
      const diff = timeValue(b.updatedAt) - timeValue(a.updatedAt);
      if (diff !== 0) return diff;
      return a.title.localeCompare(b.title);
    });
  }, [items, defaultTab, search]);

  const searching = search.trim().length > 0;
  const emptyText = searching
    ? "没有找到相关文件"
    : defaultTab === "mine"
      ? "还没有创作"
      : "还没有人分享给你";

  // ── 行内动作 ────────────────────────────────────────────────────────────

  const artifactUrl = useCallback(
    (slug: string) =>
      `${(serverUrl ?? "").replace(/\/$/, "")}/code/artifact/${slug}`,
    [serverUrl],
  );

  const handleCopyLink = useCallback(
    async (slug: string) => {
      const ok = await copyText(artifactUrl(slug));
      showToast(
        ok ? "链接已复制" : "复制失败，请手动复制",
        ok ? "success" : "error",
      );
    },
    [artifactUrl, showToast],
  );

  const handleOpenInBrowser = useCallback(
    (slug: string) => {
      postMessage({ command: "openExternal", url: artifactUrl(slug) });
    },
    [artifactUrl, postMessage],
  );

  const applyShareToRow = useCallback(
    (slug: string, mode: ArtifactShareMode, emails: string[]) => {
      setItems((prev) =>
        prev.map((item) =>
          item.slug === slug
            ? {
                ...item,
                shareMode: mode,
                sharedEmails: mode === "users" ? emails : undefined,
              }
            : item,
        ),
      );
    },
    [],
  );

  // ── 文件名重命名（交互原型，见上方 `renaming` 注释） ──────────────────────

  const startRename = useCallback((slug: string, title: string) => {
    renameCanceledRef.current = false;
    // 换一行编辑：上一行在途的提交作废，别把结果写到已经换人的输入框上。
    renameRequestRef.current += 1;
    setRenaming({
      slug,
      draft: title,
      original: title,
      error: null,
      saving: false,
    });
  }, []);

  const cancelRename = useCallback(() => {
    // 先打标记再退出：setRenaming(null) 卸载 input 会顺带触发一次 blur，
    // commitRename 见到这个标记就当作「主动取消」，不写数据。
    renameCanceledRef.current = true;
    renameRequestRef.current += 1;
    setRenaming(null);
  }, []);

  const commitRename = useCallback(async () => {
    if (!renaming || renaming.saving) return;
    if (renameCanceledRef.current) {
      renameCanceledRef.current = false;
      return;
    }
    // 换行 / 连续空白折叠成一个空格（spec 边界第 1 条）。
    const nextTitle = renaming.draft.replace(/\s+/g, " ").trim();
    if (!nextTitle) {
      setRenaming({ ...renaming, error: "名称不能为空" });
      return;
    }
    if (nextTitle.length > ARTIFACT_TITLE_MAX) {
      setRenaming({
        ...renaming,
        error: `名称最多 ${ARTIFACT_TITLE_MAX} 个字`,
      });
      return;
    }
    // 名字没动（只是点开又回车/失焦）：直接收起，不写数据也不给「已重命名」。
    if (nextTitle === renaming.original) {
      setRenaming(null);
      return;
    }
    const request = ++renameRequestRef.current;
    setRenaming({ ...renaming, saving: true, error: null });
    try {
      await commitRenamePlaceholder();
      // 期间用户按了 Esc 或点开另一行：这次结果作废。
      if (renameRequestRef.current !== request) return;
      setItems((prev) =>
        prev.map((item) =>
          item.slug === renaming.slug ? { ...item, title: nextTitle } : item,
        ),
      );
      setRenaming(null);
      // 原型期不能断言「已生效」：接口还没接，刷新列表就还原（spec 外部依赖
      // 第 8 条）。文案带限定语，避免把一次本页写当成服务端写成功。
      showToast("已重命名（本页演示，接口未接入）");
    } catch (error) {
      if (renameRequestRef.current !== request) return;
      // spec 场景 9：输入框保持打开、输入不被清空，就地给失败原因；
      // 原型期的重试入口就是「再按一次回车 / 再失焦一次」。
      setRenaming((prev) =>
        prev
          ? {
              ...prev,
              saving: false,
              error: `保存失败：${error instanceof Error ? error.message : String(error)}`,
            }
          : prev,
      );
    }
  }, [renaming, showToast]);

  const handleDeleted = useCallback((slug: string) => {
    setItems((prev) => prev.filter((item) => item.slug !== slug));
  }, []);

  handleDeletedRef.current = handleDeleted;

  // ── 渲染 ────────────────────────────────────────────────────────────────

  return (
    <div className="artifacts-page" data-testid="artifacts-page" ref={pageRef}>
      <div className="desktop-page-toolbar">
        {macTrafficSpacer && (
          <div
            className="desktop-page-mac-traffic"
            aria-hidden="true"
            data-testid="artifacts-mac-traffic"
          />
        )}
        {collapsed && (
          <>
            {onExpandSidebar && (
              <Tooltip text="展开侧边栏" position="bottom">
                <button
                  type="button"
                  className="desktop-page-icon-btn"
                  onClick={onExpandSidebar}
                  data-testid="artifacts-expand-sidebar"
                  aria-label="展开侧边栏"
                >
                  <SidebarExpandIcon />
                </button>
              </Tooltip>
            )}
            <span className="desktop-page-toolbar-divider" />
          </>
        )}
        <button
          type="button"
          className="desktop-page-back"
          onClick={onBack}
          title="返回当前会话"
          data-testid="artifacts-back"
        >
          <span className="codicon codicon-arrow-left" aria-hidden="true" />
          返回当前会话
        </button>
      </div>

      <div className="artifacts-content">
        {/* 页头：与插件市场同形（`h1` + 一句说明），让整页第一眼有标题。
            设计师 2026-11-06：「顶部最好和插件市场类似，有个主页面的标题和
            简单介绍文案」。 */}
        <header className="artifacts-page-header">
          <div className="artifacts-page-header-text">
            <h1>创作集</h1>
            <p>这里有发布和共享给你的作品，随时和团队一起分享创作吧</p>
          </div>
          <div className="artifacts-page-header-actions">
            <button
              type="button"
              className="artifacts-primary-btn"
              onClick={() => setNewOpen(true)}
              data-testid="artifacts-new"
            >
              添加作品
            </button>
          </div>
        </header>

        {/* 主 tab：固定两档分组 —— 我发布的 / 共享给我的。横向独占一行、工具条
            下方，表格随之占满整宽。 */}
        <div className="artifacts-tabs-row">
          <div
            className="artifacts-tabs"
            role="tablist"
            ref={tabsStripRef}
            onKeyDown={handleTabsKeyDown}
          >
            <button
              type="button"
              role="tab"
              aria-selected={defaultTab === "mine"}
              className={`artifacts-tab${defaultTab === "mine" ? " is-active" : ""}`}
              onClick={() => setDefaultTab("mine")}
              data-testid="artifacts-tab-mine"
              tabIndex={defaultTab === "mine" ? 0 : -1}
            >
              我发布的
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={defaultTab === "shared"}
              className={`artifacts-tab${defaultTab === "shared" ? " is-active" : ""}`}
              onClick={() => setDefaultTab("shared")}
              data-testid="artifacts-tab-shared"
              tabIndex={defaultTab === "shared" ? 0 : -1}
            >
              共享给我的
            </button>
          </div>
          <div className="artifacts-tabs-actions">
            <SearchField
              value={search}
              onChange={setSearch}
              placeholder="搜索文件名称"
              testId="artifacts-search"
              clearTestId="artifacts-search-clear"
            />
            {/* 刷新仍收成图标键（1030 评论：hover 出 tooltip；刷新中图标原地
                旋转 + aria-busy，不改文案以免撑宽整行）。 */}
            <Tooltip text="刷新" position="bottom">
              <button
                type="button"
                className="artifacts-header-icon-btn"
                onClick={() => requestList(true)}
                disabled={refreshing || loading}
                aria-label="刷新"
                aria-busy={refreshing}
                data-testid="artifacts-refresh"
              >
                <RefreshIcon
                  className={`artifacts-header-icon${refreshing ? " is-spinning" : ""}`}
                />
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="artifacts-main">
          {authRequired ? (
            <div className="artifacts-state" data-testid="artifacts-auth">
              <p>请先登录后再查看创作集。</p>
              {onLogin && (
                <button
                  type="button"
                  className="artifacts-primary-btn"
                  onClick={onLogin}
                >
                  去登录
                </button>
              )}
            </div>
          ) : loading ? (
            <div className="artifacts-state" data-testid="artifacts-loading">
              加载中…
            </div>
          ) : error ? (
            <div className="artifacts-state" data-testid="artifacts-error">
              <p>{error}</p>
              <button
                type="button"
                className="artifacts-secondary-btn"
                onClick={() => requestList(true)}
              >
                重试
              </button>
            </div>
          ) : scopeItems.length === 0 ? (
            <div
              className="artifacts-state artifacts-state--empty"
              data-testid="artifacts-empty"
            >
              {/* 设计师 2026-10-23 预览评论（点 div.artifacts-state「还没有创作」）：
                    「文案上面加个创作集的图标」，并指定「参考」计划面板空态
                    （div.desktop-panel-placeholder.plan-pane-placeholder-empty）——
                    即图标在上、文案在下、竖排居中，图标 24px、与文案 12px。
                    图标复用侧栏「创作集」入口那一枚（ArtifactsIcon，16 画板、
                    stroke 1.4），颜色随空态的次级字色（currentColor 继承）。 */}
              <ArtifactsIcon className="artifacts-empty-icon" />
              <span>{emptyText}</span>
            </div>
          ) : (
            <table className="artifacts-table" data-testid="artifacts-table">
              <thead>
                <tr>
                  <th className="artifacts-col-name">文件名称</th>
                  <th className="artifacts-col-owner">发布人</th>
                  <th className="artifacts-col-time">最近发布时间</th>
                  <th className="artifacts-col-share">分享给</th>
                  <th className="artifacts-col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {scopeItems.map((item) => {
                  const share = shareCell(item);
                  // 当前账号自己发布的行：邮箱后标「（我）」。宿主的 `rel` 已经
                  // 区分 mine / shared，不用拿邮箱去比当前账号。
                  const ownerLabel =
                    item.rel === "mine"
                      ? `${item.ownerEmail ?? "—"}（我）`
                      : (item.ownerEmail ?? "—");
                  return (
                    <tr
                      key={item.slug}
                      data-testid={`artifacts-row-${item.slug}`}
                    >
                      <td
                        className="artifacts-col-name"
                        data-renaming={
                          renaming?.slug === item.slug ? "true" : undefined
                        }
                      >
                        {renaming?.slug === item.slug ? (
                          /* 编辑态：图标 + 输入框（点开即全选，回车/失焦保存、
                             Esc 取消）。名称规则见 spec「重命名创作」。 */
                          <div className="artifacts-file-cell">
                            <FileCodeIcon
                              className="artifacts-file-icon"
                              aria-hidden
                            />
                            <input
                              className="artifacts-rename-input"
                              value={renaming.draft}
                              autoFocus
                              aria-label="创作名称"
                              aria-invalid={renaming.error ? true : undefined}
                              aria-busy={renaming.saving || undefined}
                              disabled={renaming.saving}
                              data-testid={`artifacts-rename-input-${item.slug}`}
                              onChange={(event) =>
                                setRenaming({
                                  ...renaming,
                                  draft: event.target.value,
                                  error: null,
                                })
                              }
                              onFocus={(event) => event.currentTarget.select()}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  void commitRename();
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  cancelRename();
                                }
                              }}
                              onBlur={commitRename}
                            />
                            {/* 进行中与失败共用同一个浮层位置（二选一），
                                表格行高都不动。 */}
                            {renaming.saving ? (
                              <span
                                className="artifacts-rename-saving"
                                role="status"
                                data-testid="artifacts-rename-saving"
                              >
                                保存中…
                              </span>
                            ) : (
                              renaming.error && (
                                <span
                                  className="artifacts-rename-error"
                                  role="alert"
                                  data-testid="artifacts-rename-error"
                                >
                                  {renaming.error}
                                </span>
                              )
                            )}
                          </div>
                        ) : (
                          <div className="artifacts-file-cell">
                            <button
                              type="button"
                              className="artifacts-file-btn"
                              title={item.title}
                              onClick={() => handleOpenInBrowser(item.slug)}
                              data-testid={`artifacts-open-${item.slug}`}
                            >
                              <FileCodeIcon
                                className="artifacts-file-icon"
                                aria-hidden
                              />
                              <span className="artifacts-file-name">
                                {item.title}
                              </span>
                            </button>
                            {/* 只有自有行能改名（共享行没有写权限，不给入口）。 */}
                            {item.rel === "mine" && (
                              <button
                                type="button"
                                className="artifacts-rename-btn"
                                title="重命名"
                                aria-label={`重命名 ${item.title}`}
                                data-testid={`artifacts-rename-${item.slug}`}
                                onClick={() =>
                                  startRename(item.slug, item.title)
                                }
                              >
                                <QueueEditIcon className="artifacts-rename-icon" />
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="artifacts-col-owner">
                        {/* 邮箱过长时只截邮箱，「（我）」不被省略号吃掉。 */}
                        <span className="artifacts-owner" title={ownerLabel}>
                          <span className="artifacts-owner-email">
                            {item.ownerEmail ?? "—"}
                          </span>
                          {item.rel === "mine" && (
                            <span className="artifacts-owner-self">（我）</span>
                          )}
                        </span>
                      </td>
                      <td className="artifacts-col-time">
                        {formatTime(item.updatedAt)}
                      </td>
                      <td className="artifacts-col-share">
                        <span
                          className="artifacts-share-text"
                          title={share.title}
                        >
                          {share.text}
                        </span>
                      </td>
                      <RowActions
                        slug={item.slug}
                        onCopy={() => handleCopyLink(item.slug)}
                        onOpen={() => handleOpenInBrowser(item.slug)}
                        onShare={
                          item.rel === "mine"
                            ? () => setShareSlug(item.slug)
                            : undefined
                        }
                        onDelete={
                          item.rel === "mine"
                            ? () =>
                                setConfirm({
                                  kind: "delete",
                                  slug: item.slug,
                                  title: item.title,
                                })
                            : undefined
                        }
                      />
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {shareSlug && (
        <ShareDialog
          slug={shareSlug}
          postMessage={postMessage}
          onClose={() => setShareSlug(null)}
          onSaved={(mode, emails, message) => {
            applyShareToRow(shareSlug, mode, emails);
            showToast(message);
            setShareSlug(null);
          }}
        />
      )}

      {confirm && (
        <Modal
          title="删除创作"
          testid="artifacts-delete-dialog"
          onClose={() => setConfirm(null)}
          footer={
            <>
              <button
                type="button"
                className="artifacts-secondary-btn"
                onClick={() => setConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="artifacts-danger-btn"
                onClick={() => {
                  const requestId = nextRequestId();
                  deleteRequestRef.current = requestId;
                  deleteTargetRef.current = {
                    slug: confirm.slug,
                    title: confirm.title,
                  };
                  postMessage({
                    command: "desktopArtifactDelete",
                    requestId,
                    slug: confirm.slug,
                  });
                  setConfirm(null);
                }}
                data-testid="artifacts-delete-confirm"
              >
                删除
              </button>
            </>
          }
        >
          {/* 服务端这个接口是整篇硬删除（版本 + 上传资源 + 分享记录一起没、
              404 且不可恢复）——文案必须按实际行为写。旧文案只说「不会删除
              本地文件」，读起来像「把发布撤下来」，与实际后果不符（#3409）。 */}
          <p>
            将永久删除「{confirm.title}」及其全部版本、上传的资源与分享记录，
            <strong>不可恢复</strong>；本地文件不受影响。
          </p>
        </Modal>
      )}

      {newOpen && (
        <Modal
          title="添加作品"
          testid="artifacts-new-dialog"
          onClose={() => setNewOpen(false)}
          footer={null}
          className="artifacts-modal-wide"
        >
          <p className="artifacts-hint">
            选择你要创建的类型，可通过预填的提示词修改并进行创作
          </p>
          <div className="artifacts-template-grid">
            {NEW_TEMPLATES.map((template) => (
              <button
                key={template.id}
                type="button"
                className="artifacts-template-card"
                onClick={() => {
                  setNewOpen(false);
                  onNewFromTemplate(
                    `${template.prompt}${PUBLISH_AFTER_REVIEW}`,
                  );
                }}
                data-testid={`artifacts-template-${template.id}`}
              >
                <span className="artifacts-template-name">{template.name}</span>
                <span className="artifacts-template-desc">
                  {template.prompt}
                </span>
              </button>
            ))}
          </div>
        </Modal>
      )}

      {toast && (
        <div
          className={`artifacts-toast artifacts-toast--${toast.type}`}
          role="status"
          data-testid="artifacts-toast"
          style={toastCenterX !== null ? { left: toastCenterX } : undefined}
        >
          <ToastGlyph kind={toast.type} />
          <span className="artifacts-toast-message">{toast.message}</span>
        </div>
      )}
    </div>
  );
};

// ── 分享弹层 ──────────────────────────────────────────────────────────────

interface ShareDialogProps {
  slug: string;
  postMessage: (message: unknown) => void;
  onClose: () => void;
  onSaved: (mode: ArtifactShareMode, emails: string[], message: string) => void;
}

const ShareDialog: React.FC<ShareDialogProps> = ({
  slug,
  postMessage,
  onClose,
  onSaved,
}) => {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<ArtifactShareMode>("owner");
  const [pinnedVersion, setPinnedVersion] = useState<string>("");
  const [versions, setVersions] = useState<ArtifactVersionOption[]>([]);
  const [selectedMembers, setSelectedMembers] = useState<
    ArtifactMemberCandidate[]
  >([]);
  const [memberQuery, setMemberQuery] = useState("");
  const [candidates, setCandidates] = useState<ArtifactMemberCandidate[]>([]);
  // 成员搜索的错误挂在「是哪一版搜索」上：mode / 关键词 / 重试次数任一变化就是新的
  // 一版，上一版的错误提示在 render 期自动失效 —— 不必在发请求时先 setState 清空。
  const [memberSearchRetry, setMemberSearchRetry] = useState(0);
  const memberSearchKey = `${mode}\u0000${memberQuery}\u0000${memberSearchRetry}`;
  const [memberErrorFor, setMemberErrorFor] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const memberError =
    memberErrorFor !== null && memberErrorFor.key === memberSearchKey
      ? memberErrorFor.message
      : null;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const viewRequestRef = useRef<string | null>(null);
  const memberRequestRef = useRef<string | null>(null);
  const saveRequestRef = useRef<string | null>(null);

  const requestMembers = useCallback(
    (query: string) => {
      const requestId = nextRequestId();
      memberRequestRef.current = requestId;
      postMessage({
        command: "desktopArtifactMembersSearch",
        requestId,
        search: query,
      });
    },
    [postMessage],
  );

  useEffect(() => {
    const requestId = nextRequestId();
    viewRequestRef.current = requestId;
    postMessage({ command: "desktopArtifactShareView", requestId, slug });
  }, [postMessage, slug]);

  useEffect(() => {
    if (mode !== "users") return;
    requestMembers(memberQuery);
  }, [mode, memberQuery, memberSearchRetry, requestMembers]);

  useHostMessage((message) => {
    const data = message as { command?: string; requestId?: string };
    if (data.command === "desktopArtifactShareView") {
      if (data.requestId !== viewRequestRef.current) return;
      const payload = message as {
        title?: string;
        mode?: ArtifactShareMode;
        pinnedVersion?: number | null;
        sharedUsers?: ArtifactMemberCandidate[];
        versions?: ArtifactVersionOption[];
        error?: string;
      };
      setLoading(false);
      if (payload.error) {
        setLoadError(payload.error);
        return;
      }
      setTitle(payload.title ?? slug);
      setMode(payload.mode ?? "owner");
      setPinnedVersion(
        payload.pinnedVersion === null || payload.pinnedVersion === undefined
          ? ""
          : String(payload.pinnedVersion),
      );
      setVersions(payload.versions ?? []);
      setSelectedMembers(payload.sharedUsers ?? []);
      return;
    }
    if (data.command === "desktopArtifactMembersSearch") {
      if (data.requestId !== memberRequestRef.current) return;
      const payload = message as {
        members?: ArtifactMemberCandidate[];
        error?: string;
      };
      if (payload.error) {
        setMemberErrorFor({ key: memberSearchKey, message: payload.error });
        return;
      }
      setMemberErrorFor(null);
      setCandidates(payload.members ?? []);
      return;
    }
    if (data.command === "desktopArtifactShareSave") {
      if (data.requestId !== saveRequestRef.current) return;
      const payload = message as {
        mode?: ArtifactShareMode;
        userIds?: string[];
        pinnedVersion?: number | null;
        error?: string;
        notFound?: boolean;
      };
      setSaving(false);
      if (payload.error) {
        setSaveError(payload.notFound ? "该创作已被删除" : payload.error);
        return;
      }
      const emails = selectedMembers.map((m) => m.email);
      onSaved(payload.mode ?? mode, emails, "分享设置已保存");
      return;
    }
  });

  const toggleMember = (member: ArtifactMemberCandidate) => {
    setSelectedMembers((prev) =>
      prev.some((m) => m.userId === member.userId)
        ? prev.filter((m) => m.userId !== member.userId)
        : [...prev, member],
    );
  };

  const handleSave = () => {
    if (mode === "users" && selectedMembers.length === 0) {
      setSaveError("请至少选择 1 位用户");
      return;
    }
    setSaveError(null);
    setSaving(true);
    const requestId = nextRequestId();
    saveRequestRef.current = requestId;
    postMessage({
      command: "desktopArtifactShareSave",
      requestId,
      slug,
      mode,
      userIds:
        mode === "users" ? selectedMembers.map((m) => m.userId) : undefined,
      pinnedVersion: pinnedVersion === "" ? null : Number(pinnedVersion),
    });
  };

  return (
    <Modal
      title="分享"
      testid="artifacts-share-dialog"
      onClose={onClose}
      footer={
        <>
          <span className="artifacts-footer-spacer" />
          <button
            type="button"
            className="artifacts-secondary-btn"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="artifacts-primary-btn"
            onClick={handleSave}
            disabled={saving || loading || !!loadError}
            data-testid="artifacts-share-save"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      {/* 设计师 2026-10-23 预览评论：这组 radio「样式和间距也修改」⇒
                改为自绘指示器（原生 input 视觉隐藏、保留语义与键盘），规格取
                skill `references/common-components.md` §Choice controls
                「Desktop Radio and Checkbox」（16×16 环 / 选中实心 + 圆点）；
                inline 组只复用指示器几何与颜色，不带卡片内衬/描边/圆角。 */}
      {loading ? (
        <p>加载中…</p>
      ) : loadError ? (
        <p className="artifacts-form-error">{loadError}</p>
      ) : (
        <div className="artifacts-form">
          <p className="artifacts-share-title" title={title}>
            {title}
          </p>
          <fieldset className="artifacts-fieldset">
            <legend>分享给</legend>
            {(
              [
                ["owner", "仅自己"],
                ["users", "指定用户"],
                ["org", "企业成员"],
              ] as Array<[ArtifactShareMode, string]>
            ).map(([value, label]) => (
              <label key={value} className="artifacts-radio">
                <input
                  type="radio"
                  name="artifact-share-mode"
                  checked={mode === value}
                  onChange={() => setMode(value)}
                  data-testid={`artifacts-share-mode-${value}`}
                />
                <span
                  className="artifacts-radio-indicator"
                  aria-hidden="true"
                />
                <span className="artifacts-radio-text">{label}</span>
              </label>
            ))}
          </fieldset>

          {mode === "users" && (
            <div
              className="artifacts-member-picker"
              data-testid="artifacts-member-picker"
            >
              <SearchField
                value={memberQuery}
                onChange={setMemberQuery}
                placeholder="按邮箱搜索成员"
                testId="artifacts-member-search"
                clearTestId="artifacts-member-search-clear"
              />
              {memberError ? (
                <div className="artifacts-member-error">
                  <span>{memberError}</span>
                  <button
                    type="button"
                    className="artifacts-link-btn"
                    onClick={() => setMemberSearchRetry((n) => n + 1)}
                  >
                    重试
                  </button>
                </div>
              ) : (
                <ul className="artifacts-member-list">
                  {candidates.length === 0 ? (
                    <li className="artifacts-member-empty">没有匹配的成员</li>
                  ) : (
                    candidates.map((member) => {
                      const checked = selectedMembers.some(
                        (m) => m.userId === member.userId,
                      );
                      return (
                        <li key={member.userId}>
                          <label className="artifacts-member-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleMember(member)}
                              data-testid={`artifacts-member-${member.userId}`}
                            />
                            {/* 设计师 2026-10-23 预览评论：成员多选框「样式也优化
                                一下」⇒ 按 skill `references/common-components.md`
                                §Choice controls「Desktop Radio and Checkbox」改成
                                16×16 自绘方框（1px 圆角方框 / 选中实心 + 对勾，
                                对勾 Light 1.7 / Dark 2.1 圆头），与上面那组 radio
                                同一套语言；原生 input 保留语义与键盘。 */}
                            <CheckIndicator />
                            <span className="artifacts-checkbox-text">
                              {member.email}
                            </span>
                          </label>
                        </li>
                      );
                    })
                  )}
                </ul>
              )}
              {/* 设计师 2026-11-19 预览评论：已添加的成员放在搜索/候选**下方**，
                  并由一个背景色块承载、内部滚动（版式与取值见 ArtifactsPage.css
                  的 `.artifacts-selected-members` 注释）。 */}
              {selectedMembers.length > 0 && (
                <div className="artifacts-selected-members">
                  {selectedMembers.map((member) => (
                    <span key={member.userId} className="artifacts-chip">
                      {member.email}
                      <button
                        type="button"
                        aria-label={`取消选择 ${member.email}`}
                        onClick={() => toggleMember(member)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 设计师 2026-11-19 预览评论（点 `select`「最新版本v3 · 加入深色模式v2 ·
              补充分享弹层v1」）：「这个选择器下拉列表的面板参考规范」。
              原生 select 的弹层由 Chromium/系统绘制，位置/宽度/圆角/阴影/项高/hover
              一律不受 CSS 控制 ⇒ 桌面端换成自绘 listbox（复用 `SettingsSelect`，弹层
              皮肤与设置页下拉同一条声明；组件内部已按宿主分叉，插件端仍是
              原生 select）。触发器盒由 ArtifactsPage.css 里 `.artifacts-field
              .settings-select-trigger` 接管，与改前逐值相同。包裹元素同时从 `<label>`
              改成 `<div>`：内部不再是表单控件而是按钮，label 会让整行点击都触发按钮。 */}
          <div className="artifacts-field">
            <span>查看者版本</span>
            <SettingsSelect
              label="查看者版本"
              value={pinnedVersion}
              testId="artifacts-share-version"
              onChange={setPinnedVersion}
              options={[
                { value: "", label: "最新版本" },
                ...versions.map((version) => ({
                  value: String(version.version),
                  label: `v${version.version}${version.label ? ` · ${version.label}` : ""}`,
                })),
              ]}
            />
          </div>

          {saveError && <p className="artifacts-form-error">{saveError}</p>}
        </div>
      )}
    </Modal>
  );
};

// ── 通用弹层 ──────────────────────────────────────────────────────────────

interface ModalProps {
  title: string;
  testid: string;
  children: React.ReactNode;
  footer: React.ReactNode;
  onClose: () => void;
  /** 附加在 `.artifacts-modal` 上的类名（宽度等变体），默认不限。 */
  className?: string;
  /**
   * 尺寸档位，落到 `data-size`，宽度由 host-desktop.css 按档位给：`compact` = 只有
   * 一颗输入框的单字段表单（440 宽）。用属性而不是靠 `aria-label`（= 标题文案）
   * 匹配——标题一改，宽度就不会再静默漂回表单档的 560。
   */
  size?: "compact";
}

const Modal: React.FC<ModalProps> = ({
  title,
  testid,
  children,
  footer,
  onClose,
  className,
  size,
}) => (
  <div className="artifacts-modal-backdrop" onClick={onClose}>
    <div
      className={className ? `artifacts-modal ${className}` : "artifacts-modal"}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testid}
      data-size={size}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="artifacts-modal-header">
        <span>{title}</span>
        <button
          type="button"
          className="artifacts-modal-close"
          aria-label="关闭"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="artifacts-modal-body">{children}</div>
      {footer && <div className="artifacts-modal-footer">{footer}</div>}
    </div>
  </div>
);

export default ArtifactsPage;
