/**
 * 聊天区的纯显示偏好。
 *
 * 与侧边栏折叠（`DesktopChromeContext`）、Artifacts 视图模式同档：按端存
 * localStorage，不落 settings.json、不进会话、不参与提示词，因此没有配置面
 * 那圈白名单要同步（对照 `focusView` 一旦要进 settings 就得改十来个宿主文件）。
 *
 * **入口在设置页，不在聊天界面**（2026-11-27 用户拍板）：开关挪到「全局设置 ›
 * 聊天显示」后，设置页与聊天视图可能是两块不同的渲染面 —— 插件端是同一个
 * webview 内的页面切换，桌面端设置是独立窗口 —— 所以写完要能通知到已挂载的
 * 那个视图：同页面靠 listeners，跨窗口靠 storage 事件。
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

const FOCUS_VIEW_KEY = "wave.chat.focusView";
const SESSION_RAIL_KEY = "wave.chat.sessionRailShown";

const focusViewPreference = createBooleanPreference(FOCUS_VIEW_KEY, false);
const sessionRailPreference = createBooleanPreference(SESSION_RAIL_KEY, false);

export const readFocusViewPreference = (): boolean =>
  focusViewPreference.read();
export const writeFocusViewPreference = (value: boolean): void =>
  focusViewPreference.write(value);
export const subscribeFocusViewPreference = (
  listener: (value: boolean) => void,
): (() => void) => focusViewPreference.subscribe(listener);

/**
 * 对话信息栏是否显示。默认**收起**：列里现在只有一行上下文用量，默认常驻一列
 * 280 宽的空白会显得很空（对标 CC 的默认 true 那是有内容垫着的形态）。等第二块
 * 实质内容（本对话改动摘要）落地后再评估翻回默认显示；打开后落 `"1"`，跨窗口
 * 靠 storage 事件同步。
 */
export const readSessionRailPreference = (): boolean =>
  sessionRailPreference.read();
export const writeSessionRailPreference = (value: boolean): void =>
  sessionRailPreference.write(value);
export const subscribeSessionRailPreference = (
  listener: (value: boolean) => void,
): (() => void) => sessionRailPreference.subscribe(listener);
