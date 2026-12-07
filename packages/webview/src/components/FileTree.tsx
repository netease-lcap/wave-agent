import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FileItem } from "../types";
import type { FileTreeEntry } from "wave-webview-fixtures";
import { childPath, baseNameOf } from "../utils/fileTreePaths";
import { isDesktopHost } from "../utils/platform";
import { ChevronIcon } from "./ChevronIcon";
import { FileTypeIcon } from "./FileTypeIcon";
import { FolderIcon } from "./FolderIcon";

/** Per-directory listing state, keyed by the directory's absolute path. */
export interface DirEntryState {
  loading?: boolean;
  error?: string;
  entries?: FileTreeEntry[];
  /** Post-filter count before the per-level cap (the 「还有 N 项」 row). */
  total?: number;
}

export interface FileTreeProps {
  /** Workspace root of the tree — the session's stable root, never a bash `cd`. */
  root: string;
  /** Expanded directories (absolute paths). Owned by the pane so 「在文件树中
   *  显示」 can expand ancestors from outside the tree. */
  expanded: Set<string>;
  onToggleDir: (path: string) => void;
  /** Listings already fetched (lazily, level by level). */
  dirs: Record<string, DirEntryState>;
  /** Ask the host for one level; only called for a directory not yet loaded. */
  onNeedDir: (path: string) => void;
  activePath?: string;
  onOpenFile: (path: string) => void;
  /** Bumps when 「在文件树中显示」 is invoked; reveals `activePath`. */
  revealTick: number;

  // ---- 过滤框（spec「文件面板按名字查找」）----
  filter: string;
  onFilterChange: (value: string) => void;
  filterResults: FileItem[];
  filterLoading: boolean;
  filterError?: string;
  selectedIndex: number;
  onSelectedIndexChange: (index: number) => void;
  onPickResult: (file: FileItem) => void;
}

interface TreeRow {
  path: string;
  name: string;
  depth: number;
  type: "dir" | "file";
  expanded: boolean;
  /** Loading / error state for a directory row (rendered as a child line). */
  state?: DirEntryState;
}

/**
 * `[data-tree-path="…"]` for a path that may hold quotes or backslashes.
 * Those two are the only characters that can break out of a quoted attribute
 * selector, so escaping them by hand keeps the lookup free of `CSS.escape`.
 */
const treePathSelector = (path: string) =>
  `[data-tree-path="${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;

/** Per-level cap notice: the host keeps at most this many rows per level. */
const ROW_LIMIT_NOTICE = (hidden: number) => `还有 ${hidden} 项未显示`;

/**
 * 「在文件树中显示」命中后高亮多久（ms）。对齐 CC 桌面端 reveal 的一次闪烁
 * （它给 1200ms）：再短看不出定位过，再长就变成第二个选中态。
 */
const REVEAL_FLASH_MS = 1200;

/**
 * The file panel's directory tree (spec desktop-file-panel.md「文件面板工作区
 * 目录树」): lazy per level, keyboard navigable, with the workspace file filter
 * at the top. It paints only what the host has already listed — expansion is
 * what triggers a listing, so opening the panel costs one directory read.
 */
export const FileTree: React.FC<FileTreeProps> = ({
  root,
  expanded,
  onToggleDir,
  dirs,
  onNeedDir,
  activePath,
  onOpenFile,
  revealTick,
  filter,
  onFilterChange,
  filterResults,
  filterLoading,
  filterError,
  selectedIndex,
  onSelectedIndexChange,
  onPickResult,
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);

  const filtering = filter.length > 0;
  const files = useMemo(
    () => filterResults.filter((f) => !f.isDirectory),
    [filterResults],
  );

  // Flatten the visible part of the tree: root row, then each expanded level.
  const rows = useMemo(() => {
    const out: TreeRow[] = [];
    const rootName = baseNameOf(root) || root;
    out.push({
      path: root,
      name: rootName,
      depth: 0,
      type: "dir",
      expanded: true,
      state: dirs[root],
    });
    const walk = (dir: string, depth: number) => {
      for (const entry of dirs[dir]?.entries ?? []) {
        const path = childPath(dir, entry.name);
        const isDir = entry.type === "dir";
        const isExpanded = isDir && expanded.has(path);
        out.push({
          path,
          name: entry.name,
          depth,
          type: entry.type,
          expanded: isExpanded,
          state: isDir ? dirs[path] : undefined,
        });
        if (isExpanded) walk(path, depth + 1);
      }
    };
    walk(root, 1);
    return out;
  }, [root, dirs, expanded]);

  // Lazily fetch a level the moment it becomes visible. The root has no toggle,
  // so it is requested here rather than in the click handler.
  useEffect(() => {
    for (const row of rows) {
      if (row.type !== "dir" || !row.expanded) continue;
      // 折叠的目录等展开再读：打开面板只付一层目录的开销（场景 2）。
      if (row.state?.loading || row.state?.entries || row.state?.error)
        continue;
      onNeedDir(row.path);
    }
  }, [rows, onNeedDir]);

  // 「在文件树中显示」: bring the active file's row into view and flash it, once
  // per tick. `rows` is a dependency because the row may not be on screen yet —
  // revealing an ancestor that is still being listed must retry as soon as that
  // level lands, not silently scroll nothing (the pane's ancestors arrive one
  // level at a time, each answered by the host).
  const [revealFlash, setRevealFlash] = useState<number | null>(null);
  const revealedTickRef = useRef(0);
  useEffect(() => {
    if (!revealTick || !activePath || !listRef.current) return;
    if (revealedTickRef.current === revealTick) return;
    const row = listRef.current.querySelector<HTMLElement>(
      treePathSelector(activePath),
    );
    if (!row) return;
    row.scrollIntoView?.({ block: "nearest" });
    revealedTickRef.current = revealTick;
    setRevealFlash(revealTick);
  }, [revealTick, activePath, rows]);

  // 高亮自己退场：目标行本来就是选中态，没有这一下「本来就看得见」与「刚刚
  // 定位过去」在画面上完全一样（场景 8）。
  useEffect(() => {
    if (revealFlash === null) return;
    const timer = setTimeout(() => setRevealFlash(null), REVEAL_FLASH_MS);
    return () => clearTimeout(timer);
  }, [revealFlash]);

  /** 结果项的所在目录：相对工作区根，同名文件靠它区分（场景 2）。 */
  const dirPrefix = (path: string) => {
    const head = path.startsWith(root) ? path.slice(root.length) : path;
    return head.slice(0, Math.max(0, head.length - baseNameOf(path).length));
  };

  const activate = useCallback(
    (row: TreeRow) => {
      if (row.type === "dir") onToggleDir(row.path);
      else onOpenFile(row.path);
    },
    [onOpenFile, onToggleDir],
  );

  /**
   * Keyboard navigation follows the file-tree conventions the spec lists
   * (scenario 5): ↑/↓ move, Home/End jump, → expands or steps into the first
   * child, ← collapses or jumps to the parent, and a letter jumps to the next
   * row starting with it. Focus is roving: exactly one row holds `tabIndex=0`.
   */
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (rows.length === 0) return;
      const currentIndex = rows.findIndex((r) => r.path === focusedPath);
      const index = currentIndex < 0 ? 0 : currentIndex;
      const row = rows[index];
      const focusRow = (next: TreeRow | undefined) => {
        if (!next) return;
        setFocusedPath(next.path);
        listRef.current
          ?.querySelector<HTMLElement>(treePathSelector(next.path))
          ?.focus();
      };
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusRow(rows[Math.min(rows.length - 1, index + 1)]);
          return;
        case "ArrowUp":
          event.preventDefault();
          focusRow(rows[Math.max(0, index - 1)]);
          return;
        case "Home":
          event.preventDefault();
          focusRow(rows[0]);
          return;
        case "End":
          event.preventDefault();
          focusRow(rows[rows.length - 1]);
          return;
        case "ArrowRight": {
          event.preventDefault();
          if (row.type !== "dir") return;
          if (!row.expanded) {
            onToggleDir(row.path);
            return;
          }
          focusRow(rows[index + 1]);
          return;
        }
        case "ArrowLeft": {
          event.preventDefault();
          if (row.type === "dir" && row.expanded) {
            onToggleDir(row.path);
            return;
          }
          // Jump to the parent row (the nearest row one level up).
          for (let i = index - 1; i >= 0; i--) {
            if (rows[i].depth < row.depth) {
              focusRow(rows[i]);
              return;
            }
          }
          return;
        }
        case "Enter":
        case " ":
          event.preventDefault();
          activate(row);
          return;
        default: {
          if (event.key.length !== 1 || event.metaKey || event.ctrlKey) return;
          const letter = event.key.toLowerCase();
          const ordered = [
            ...rows.slice(index + 1),
            ...rows.slice(0, index + 1),
          ];
          const match = ordered.find((r) =>
            r.name.toLowerCase().startsWith(letter),
          );
          if (match) {
            event.preventDefault();
            focusRow(match);
          }
        }
      }
    },
    [rows, focusedPath, activate, onToggleDir],
  );

  /** Filter-box keys: ↓/↑ walk the results, Enter opens, Esc clears. */
  const handleFilterKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onFilterChange("");
        return;
      }
      if (files.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        onSelectedIndexChange(Math.min(files.length - 1, selectedIndex + 1));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        onSelectedIndexChange(Math.max(0, selectedIndex - 1));
      } else if (event.key === "Enter") {
        event.preventDefault();
        const file = files[selectedIndex];
        if (file) onPickResult(file);
      }
    },
    [files, selectedIndex, onSelectedIndexChange, onPickResult, onFilterChange],
  );

  const filterInput = (
    <input
      ref={filterInputRef}
      className="file-tree-filter"
      data-testid="file-tree-filter"
      placeholder="筛选文件…"
      value={filter}
      onChange={(e) => onFilterChange(e.target.value)}
      onKeyDown={handleFilterKeyDown}
      aria-label="筛选文件"
    />
  );

  return (
    <div className="file-tree" data-testid="file-pane-tree">
      <div className="file-tree-filter-row">
        {/* 2026-11-17 评论（她点 `input.file-tree-filter`）：「按输入框规范优化这里的
            样式，这里可以不用加搜索按钮，需要支持清空，参考
            `div.desktop-sidebar-search-field` 这里」（该 class 已随侧栏搜索框删除，
            形制以本类为准）⇒ 桌面端包一层：放大镜 + 有内容时的清空键。**放大镜随后被她拿掉**（「放大镜
            可以拿掉」）—— 这个框本来就是给目录树就地筛选的，位置已经说明它是筛选框，
            不占一颗图标；清空键保留。参照物只存在于桌面端，故结构也只在桌面端渲染，
            插件端与远控维持原来的单颗 input（与设置页插件市场搜索框同一处理）。 */}
        {isDesktopHost() ? (
          <div className="file-tree-filter-field">
            {filterInput}
            {filter !== "" && (
              <button
                type="button"
                className="file-tree-filter-clear"
                data-testid="file-tree-filter-clear"
                aria-label="清除筛选"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onFilterChange("");
                  filterInputRef.current?.focus();
                }}
              >
                <svg
                  width={12}
                  height={12}
                  viewBox="0 0 12 12"
                  aria-hidden="true"
                >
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
          </div>
        ) : (
          filterInput
        )}
      </div>
      {filtering ? (
        <div
          className="file-tree-results"
          data-testid="file-tree-filter-results"
          role="listbox"
        >
          {filterLoading && files.length === 0 && (
            <div className="file-tree-note">正在搜索…</div>
          )}
          {filterError && <div className="file-tree-note">{filterError}</div>}
          {!filterLoading && !filterError && files.length === 0 && (
            <div className="file-tree-note" data-testid="file-tree-no-match">
              未找到匹配的文件
            </div>
          )}
          {files.map((file, i) => (
            <button
              key={file.path}
              type="button"
              role="option"
              aria-selected={i === selectedIndex}
              className={`file-tree-result${i === selectedIndex ? " file-tree-result--selected" : ""}`}
              data-testid="file-tree-filter-result"
              // 同名文件靠所在相对目录区分（场景 2）。
              title={file.path}
              onMouseEnter={() => onSelectedIndexChange(i)}
              onClick={() => onPickResult(file)}
            >
              <span className="file-tree-result-name">
                {baseNameOf(file.path)}
              </span>
              <span className="file-tree-result-dir">
                {dirPrefix(file.path)}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div
          className="file-tree-rows"
          data-testid="file-tree-rows"
          role="tree"
          aria-label="工作区目录"
          ref={listRef}
          onKeyDown={handleKeyDown}
        >
          {rows.map((row) => {
            const isActive = !!activePath && row.path === activePath;
            const hidden =
              row.type === "dir" && row.state?.total !== undefined
                ? row.state.total - (row.state.entries?.length ?? 0)
                : 0;
            return (
              <React.Fragment key={row.path}>
                <div
                  role="treeitem"
                  aria-level={row.depth + 1}
                  aria-expanded={row.type === "dir" ? row.expanded : undefined}
                  aria-selected={isActive}
                  aria-label={
                    row.type === "dir"
                      ? `${row.expanded ? "折叠目录" : "展开目录"} ${row.name}`
                      : row.name
                  }
                  tabIndex={
                    focusedPath === null
                      ? row.depth === 0
                        ? 0
                        : -1
                      : focusedPath === row.path
                        ? 0
                        : -1
                  }
                  data-tree-path={row.path}
                  data-testid="file-tree-row"
                  className={`file-tree-row${row.type === "dir" ? " file-tree-row--dir" : ""}${isActive ? " file-tree-row--active" : ""}${isActive && revealFlash !== null ? " file-tree-row--revealed" : ""}`}
                  style={{ paddingLeft: 6 + row.depth * 12 }}
                  onClick={() => activate(row)}
                  onFocus={() => setFocusedPath(row.path)}
                >
                  {row.type === "dir" ? (
                    // 桌面端用官方 Figma chevron 矢量（ChevronIcon）——与侧栏会话分组头
                    // 是**同一个字形**，墨迹同宽（1029 第七轮「和图标保持一致」→ 第八轮
                    // 「比那边大了一点」，改用同源矢量后两处逐像素一致）；插件端保留
                    // 原来的「▸」文字三角，样式见 FilePane.css 的 .file-tree-caret。
                    isDesktopHost() ? (
                      <ChevronIcon
                        expanded={row.expanded}
                        className="file-tree-caret"
                      />
                    ) : (
                      <span
                        className={`file-tree-caret${row.expanded ? " file-tree-caret--open" : ""}`}
                        aria-hidden="true"
                      >
                        ▸
                      </span>
                    )
                  ) : (
                    <span className="file-tree-caret" aria-hidden="true" />
                  )}
                  {/* 文件夹 / 文件图标（1029 第十三轮）：桌面端换成产品里已在用的两颗
                      官方矢量 —— 目录 = FolderIcon（与侧栏会话分组头、工作目录下拉同一颗，
                      展开 / 收起就是文件夹开合），文件 = 按文件类型解析的 FileTypeIcon
                      （spec「文件行按类型显示图标」；数据来自 @pierre/trees 的图标集，
                      与 Claude 桌面端文件树同一套图形/配色）。codicon 是字体字形：笔画由字体
                      决定（约 1.0px），与这两处的 1.4 描边不是一套，颜色也吃
                      `--vscode-icon-foreground` 比文字浅一档。插件端保留 codicon。 */}
                  {isDesktopHost() ? (
                    row.type === "dir" ? (
                      <FolderIcon
                        expanded={row.expanded}
                        className="file-tree-icon"
                      />
                    ) : (
                      <FileTypeIcon
                        fileName={row.name}
                        size={16}
                        className="file-tree-icon"
                      />
                    )
                  ) : (
                    <i
                      className={`codicon ${row.type === "dir" ? (row.expanded ? "codicon-folder-opened" : "codicon-folder") : "codicon-file"} file-tree-icon`}
                      aria-hidden="true"
                    />
                  )}
                  <span className="file-tree-name" title={row.path}>
                    {row.name}
                  </span>
                </div>
                {row.type === "dir" && row.expanded && row.state?.loading && (
                  <div
                    className="file-tree-note file-tree-note--child"
                    style={{ paddingLeft: 18 + row.depth * 12 }}
                  >
                    正在加载…
                  </div>
                )}
                {row.type === "dir" && row.expanded && row.state?.error && (
                  // 失败保留可重试态：再点一次这一行重新请求（场景 2）。
                  <button
                    type="button"
                    className="file-tree-note file-tree-note--child file-tree-note--error"
                    style={{ paddingLeft: 18 + row.depth * 12 }}
                    data-testid="file-tree-error"
                    onClick={() => onNeedDir(row.path)}
                  >
                    {row.state.error}
                  </button>
                )}
                {row.type === "dir" &&
                  row.expanded &&
                  !row.state?.loading &&
                  !row.state?.error &&
                  row.state?.entries?.length === 0 && (
                    <div
                      className="file-tree-note file-tree-note--child"
                      data-testid="file-tree-empty-dir"
                      style={{ paddingLeft: 18 + row.depth * 12 }}
                    >
                      空目录
                    </div>
                  )}
                {row.type === "dir" && row.expanded && hidden > 0 && (
                  <div
                    className="file-tree-note file-tree-note--child"
                    style={{ paddingLeft: 18 + row.depth * 12 }}
                  >
                    {ROW_LIMIT_NOTICE(hidden)}
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default FileTree;
