import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import type { MenuAnchorRect } from "../../utils/anchoredMenu";
import { useAnchorRect, useAnchoredMenuStyle } from "../../utils/anchoredMenu";
import { useClickOutside } from "../../utils/useClickOutside";
import type { DevServerEntry, DevServerStatus } from "../../types";
import "../../styles/DevServersMenu.css";

/**
 * 预览面板头部的「服务」下拉（spec desktop/desktop-dev-servers.md 场景 9、14）。
 *
 * 规格把这里的定位钉得很死：下拉是**唯一**的启动入口（信息栏那张卡只有停止没有
 * 启动，规格场景 1/10），所以「运行」必须置灰保护 —— 启动一个进程比关掉它贵得多，
 * 多按一下不该凭空多出一个占端口的进程。
 *
 * 顺带两条边界，也来自同一处规格：
 * - 「让 AI 识别」只是**回调**：提示词追加到输入框，发不发由用户决定，组件不碰
 *   任何 host 命令（场景 23 明令不得应用自己写文件/起模型调用）；
 * - 「全部停止」要二次确认（场景 9）：一次点击连杀多个进程，误触的代价比多点
 *   一下大。
 *
 * 浮层复用仓库既有那套锚定机制（`useAnchorRect` + `useAnchoredMenuStyle`）与
 * `useClickOutside`，不另造第二套定位/关外逻辑。
 */

/** 菜单宽度：够放「名字 + localhost:5173 + 两颗动作」，又不至于在窄面板里横跳。 */
const MENU_WIDTH = 264;

/**
 * 状态文案的唯一一张表（JSX 里不再散落三元）。
 * - 运行中且拿得到端口时行上改写成 `localhost:<实际端口>`（见 `statusText`）；
 * - `stopped` 同时覆盖「从未运行」与「用户停过」，对用户是同一件事。
 */
const STATUS_LABEL: Record<DevServerStatus, string> = {
  running: "运行中",
  starting: "启动中",
  failed: "启动失败",
  exited: "已退出",
  stopped: "未运行",
};

/**
 * 行右端的字：运行中优先给 `localhost:<实际端口>` —— `port` 而不是
 * `configuredPort`，端口被占时宿主会自动避让，用户要的是能点开的那个
 * （规格场景 12）。端口还没上报时退回「运行中」，绝不画 `localhost:undefined`。
 */
const statusText = (entry: DevServerEntry): string =>
  entry.status === "running" && entry.port !== undefined
    ? `localhost:${entry.port}`
    : STATUS_LABEL[entry.status];

/**
 * 「运行」什么时候不可点：正在起 / 已经在跑。这两档下再点一次就是第二个进程
 * （规格场景 6），所以既置灰按钮，也在回调里再挡一道（合成事件仍可能命中 disabled
 * 元素，事件层不是唯一防线）。
 */
const canStart = (entry: DevServerEntry): boolean =>
  entry.status !== "starting" && entry.status !== "running";

/** 「停止」只在真有进程可停时出现，其余状态摆一颗只会让人以为服务还活着。 */
const canStop = (entry: DevServerEntry): boolean =>
  entry.status === "running" || entry.status === "starting";

/**
 * 行 title：只有「这一行还需要一句补充」时才给 —— 失败原因、或实际端口与配置端口
 * 不一致（用户回头对 launch.json 会以为配置写错了）。
 */
const rowTitle = (entry: DevServerEntry): string | undefined => {
  if (entry.status === "failed" && entry.error) return entry.error;
  if (
    entry.status === "running" &&
    entry.port !== undefined &&
    entry.configuredPort !== undefined &&
    entry.configuredPort !== entry.port
  ) {
    return `配置端口 ${entry.configuredPort}，已改用 ${entry.port}`;
  }
  return undefined;
};

/** 关闭态给锚定 hook 的占位矩形（此时菜单根本没渲染，位置无人读取）。 */
const NO_ANCHOR: MenuAnchorRect = { top: 0, bottom: 0, left: 0, right: 0 };

export interface DevServersMenuProps {
  /** 当前会话工作根的全部配置条目及其实时状态（已按会话过滤）。 */
  servers: DevServerEntry[];
  /** 日志区当前是否展开（决定那一项写「显示服务日志」还是「隐藏服务日志」）。 */
  logsVisible: boolean;
  onStart: (name: string) => void;
  onStop: (id: string) => void;
  onStopAll: () => void;
  onToggleLogs: () => void;
  /** 「让 AI 识别」：只把提示词追加到输入框，由用户自己发（组件不发送）。 */
  onAskAi: () => void;
}

export const DevServersMenu: React.FC<DevServersMenuProps> = ({
  servers,
  logsVisible,
  onStart,
  onStop,
  onStopAll,
  onToggleLogs,
  onAskAi,
}) => {
  const [open, setOpen] = useState(false);
  // 「全部停止」的两段式确认：第一下只把那一项换成「确认全部停止 / 取消」，
  // 第二下才真的停。菜单不关，用户能看清自己在确认什么。
  const [confirmingStopAll, setConfirmingStopAll] = useState(false);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const anchorRect = useAnchorRect(triggerRef, open);
  const { style, attachRef } = useAnchoredMenuStyle(
    menuRef,
    anchorRect ?? NO_ANCHOR,
    MENU_WIDTH,
    // 触发器在工具条偏左处，默认左对齐下拉；横向越界由 placeAnchoredMenu 夹回视口。
    "left",
  );

  const close = useCallback(() => {
    setOpen(false);
    setConfirmingStopAll(false);
  }, []);

  /**
   * 关外点击：触发按钮也算内部（再点一次 = toggle 关闭）。
   * `useClickOutside` 把监听延迟一帧注册，所以打开这个菜单的那次点击不会把它
   * 自己关掉。
   */
  useClickOutside({
    refs: [menuRef, triggerRef],
    enabled: open,
    onClickOutside: close,
  });

  /**
   * Esc 关闭并把焦点还给触发按钮：焦点留在被卸载的菜单项上会掉到 `body`，
   * 键盘用户就丢了自己的位置。挂在 document 上而不是菜单容器上 —— 打开后用户
   * 可能还没 Tab 进菜单，此时焦点仍在触发按钮上。
   */
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, close]);

  /**
   * 打开后把焦点送进菜单第一颗可用的按钮：下拉从键盘打开时，焦点必须已经在里面，
   * 否则 Tab 会先走进工具条后面的元素、Esc 也得先按键两次才「像是关掉了一个菜单」。
   * rAF 等一帧 —— 菜单是打开后才挂载的，本次提交时节点还不存在。
   */
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const first = menuRef.current?.querySelector<HTMLButtonElement>(
        "button:not(:disabled)",
      );
      first?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const runningCount = servers.filter(
    (entry) => entry.status === "running",
  ).length;
  const hasServers = servers.length > 0;

  const handleStart = (entry: DevServerEntry) => {
    // 置灰之外的第二道闸：重复点击不得产生第二个进程（规格场景 6）。
    if (!canStart(entry)) return;
    onStart(entry.name);
  };

  const handleToggleLogs = () => {
    onToggleLogs();
    // 日志区在面板底部展开/收起，下拉挡在它上面没有意义 —— 关掉让用户直接看到结果。
    close();
  };

  const handleAskAi = () => {
    // 只上抛。提示词落到输入框后用户的视线会移到输入框，菜单留在原地只是遮挡。
    onAskAi();
    close();
  };

  return (
    <div className="dev-servers-menu-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="dev-servers-menu-trigger"
        aria-label={
          runningCount > 0 ? `服务（${runningCount} 个运行中）` : "服务"
        }
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="dev-servers-menu-trigger"
        data-open={open ? "true" : "false"}
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setOpen(true);
        }}
      >
        <span>服务</span>
        {/* 角标只在真有服务在跑时出现：0 个运行中时这一格该留给「有没有服务」，
            不是一句「0 个运行中」的假热闹（与信息栏那张卡的摘要同口径）。 */}
        {runningCount > 0 && (
          <span
            className="dev-servers-menu-badge"
            data-testid="dev-servers-menu-badge"
          >
            {runningCount}
          </span>
        )}
      </button>

      {open && anchorRect && (
        <div
          ref={attachRef}
          id={menuId}
          role="menu"
          aria-label="服务"
          className="dev-servers-menu-popup"
          style={style}
          data-testid="dev-servers-menu"
        >
          {!hasServers ? (
            /* 没有可用配置时只给空态 + 「让 AI 识别」（规格场景 14）：这一档下
               「显示服务日志」「全部停止」都无对象可作用，摆出来只是噪音。 */
            <div
              className="dev-servers-menu-empty"
              data-testid="dev-servers-menu-empty"
            >
              项目里还没有配置开发服务器
            </div>
          ) : (
            <div className="dev-servers-menu-list">
              {servers.map((entry) => {
                const startable = canStart(entry);
                return (
                  <div
                    key={entry.id}
                    className="dev-servers-menu-row"
                    role="group"
                    aria-label={entry.name}
                    data-testid="dev-servers-menu-row"
                    data-server-id={entry.id}
                    data-server-name={entry.name}
                    data-status={entry.status}
                    title={rowTitle(entry)}
                  >
                    <span className="dev-servers-menu-row-text">
                      <span className="dev-servers-menu-row-name">
                        {entry.name}
                      </span>
                      <span
                        className="dev-servers-menu-row-status"
                        data-testid="dev-servers-menu-status"
                        data-status={entry.status}
                      >
                        {statusText(entry)}
                      </span>
                    </span>
                    <span className="dev-servers-menu-row-actions">
                      <button
                        type="button"
                        role="menuitem"
                        className="dev-servers-menu-action"
                        data-testid="dev-servers-menu-run"
                        data-server-name={entry.name}
                        aria-label={`运行 ${entry.name}`}
                        disabled={!startable}
                        onClick={() => handleStart(entry)}
                      >
                        运行
                      </button>
                      {canStop(entry) && (
                        <button
                          type="button"
                          role="menuitem"
                          className="dev-servers-menu-action"
                          data-testid="dev-servers-menu-stop"
                          data-server-id={entry.id}
                          aria-label={`停止 ${entry.name}`}
                          onClick={() => onStop(entry.id)}
                        >
                          停止
                        </button>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {hasServers && (
            <div className="dev-servers-menu-separator" role="separator" />
          )}

          {/* 「全部停止」只在 2 个以上运行中出现（规格场景 9）：1 个的时候面板上
              那颗「停止」就在同一行，专门再给一条「全部停止」是同一件事的第二种说法。 */}
          {runningCount >= 2 &&
            (confirmingStopAll ? (
              <div
                className="dev-servers-menu-confirm"
                role="group"
                aria-label="确认全部停止"
                data-testid="dev-servers-menu-stop-all-confirm"
              >
                <span className="dev-servers-menu-confirm-text">
                  停止全部 {runningCount} 个服务？
                </span>
                <button
                  type="button"
                  role="menuitem"
                  className="dev-servers-menu-action dev-servers-menu-action--danger"
                  data-testid="dev-servers-menu-stop-all-confirm-yes"
                  onClick={() => {
                    onStopAll();
                    setConfirmingStopAll(false);
                  }}
                >
                  确认全部停止
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="dev-servers-menu-action"
                  data-testid="dev-servers-menu-stop-all-confirm-cancel"
                  onClick={() => setConfirmingStopAll(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="dev-servers-menu-item"
                data-testid="dev-servers-menu-stop-all"
                onClick={() => setConfirmingStopAll(true)}
              >
                全部停止
              </button>
            ))}

          {hasServers && (
            <button
              type="button"
              role="menuitem"
              className="dev-servers-menu-item"
              data-testid="dev-servers-menu-toggle-logs"
              onClick={handleToggleLogs}
            >
              {logsVisible ? "隐藏服务日志" : "显示服务日志"}
            </button>
          )}

          {/* 常驻项（规格场景 14/23）：没有配置时它也是这一档的出口 —— 静态发现
              认不出项目时，把识别交给对话里的主 agent。 */}
          <button
            type="button"
            role="menuitem"
            className="dev-servers-menu-item"
            data-testid="dev-servers-menu-ask-ai"
            onClick={handleAskAi}
          >
            让 AI 识别
          </button>
        </div>
      )}
    </div>
  );
};

export default DevServersMenu;
