/**
 * 聊天区的纯显示偏好（按端存 localStorage）。
 *
 * 与侧边栏折叠（`DesktopChromeContext`）、Artifacts 视图模式同档：不进会话、
 * 不参与提示词。**但聚焦视图不在这一档了**（2026-12-01）：它升格成配置面的
 * 顶层键 `viewMode`，四端读同一份 `~/.wave/settings.json`，见 spec
 * ui/focus-view.md 场景 1 —— 所以那颗键由 `configurationData` 承载，本模块不再
 * 有它的读写。
 *
 * **入口在设置页，不在聊天界面**（2026-11-27 用户拍板）：设置页与聊天视图可能
 * 是两块不同的渲染面 —— 插件端是同一个 webview 内的页面切换，桌面端设置是独立
 * 窗口 —— 所以写完要能通知到已挂载的那个视图：同页面靠 listeners，跨窗口靠
 * storage 事件。
 */

interface BooleanPreference {
  read: () => boolean;
  write: (value: boolean) => void;
  subscribe: (listener: (value: boolean) => void) => () => void;
}

/**
 * 一颗默认值靠「键在不在」表达的布尔偏好：写回默认值就删键（存量用户的
 * localStorage 保持干净），非默认值才落 `"0"` / `"1"`。
 */
function createBooleanPreference(
  key: string,
  defaultValue: boolean,
): BooleanPreference {
  const listeners = new Set<(value: boolean) => void>();

  const read = (): boolean => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? defaultValue : raw === "1";
    } catch {
      return defaultValue;
    }
  };

  const write = (value: boolean): void => {
    try {
      if (value === defaultValue) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, value ? "1" : "0");
      }
    } catch {
      // 隐私模式 / 配额满：偏好退化成「只在本次页面有效」，功能本身不受影响。
    }
    // 同一页面写 localStorage 不会触发自己的 storage 事件（规范如此），所以这里
    // 手动通知本页的订阅者；跨窗口那一份由下面的 storage 监听补齐。
    listeners.forEach((listener) => listener(value));
  };

  /**
   * 只订阅`这一颗 key`：`clear()` 之类的写入 key 为 null，也要当作可能的变化
   * 处理（清空后 read 自然回到默认值，不需要额外判断）。
   */
  const subscribe = (listener: (value: boolean) => void): (() => void) => {
    listeners.add(listener);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== key) return;
      listener(read());
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  };

  return { read, write, subscribe };
}

const SESSION_RAIL_KEY = "wave.chat.sessionRailShown";

const sessionRailPreference = createBooleanPreference(SESSION_RAIL_KEY, true);

/**
 * 对话信息栏是否显示。默认**显示**（2026-12 用户拍板翻过默认值：八张卡的形态
 * 已经跑稳，常驻显示才有意义）；收起后落 `"0"`，跨窗口靠 storage 事件同步。
 */
export const readSessionRailPreference = (): boolean =>
  sessionRailPreference.read();
export const writeSessionRailPreference = (value: boolean): void =>
  sessionRailPreference.write(value);
export const subscribeSessionRailPreference = (
  listener: (value: boolean) => void,
): (() => void) => sessionRailPreference.subscribe(listener);

const WORKTREE_KEY = "wave.chat.worktreeDefault";

const worktreePreference = createBooleanPreference(WORKTREE_KEY, false);

/**
 * 桌面端新会话页 worktree 勾选项的**设备级记忆**，默认**不勾选**（2026-12-09
 * 对齐 CC：CC 的 `cc-landing-worktree-enabled` 默认 null ⇒ false，拨一次就往
 * `persisted.` 键里记，与仓库无关、不按项目分）。见 spec
 * desktop/desktop-sessions.md 场景 11–14。
 *
 * 与前两颗不同的一点：这颗的入口就在聊天界面（新会话页 / 远控新建对话弹窗），
 * 所以 `subscribe` 暂时没人用 —— 我们**不**按跨分屏实时翻转别的 pane 正在编辑
 * 的草稿，只保证下一次新建对话（或重新挂载）时读到最新值。
 *
 * 写入只在用户拨动勾选框时发生；程序不得自行改写它（切目录只重置基准分支）。
 */
export const readWorktreePreference = (): boolean => worktreePreference.read();
export const writeWorktreePreference = (value: boolean): void =>
  worktreePreference.write(value);
