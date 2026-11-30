/**
 * 对话信息栏里卡片的顺序与隐藏（spec desktop-session-rail.md「卡片的顺序与隐藏」）。
 *
 * 与 `displayPreferences.ts` 同档：按端存 localStorage，不落 settings.json、不进会话、
 * 不参与提示词，所以没有配置面那圈白名单要同步。两张偏好都是 **id 数组**：
 *
 * - `wave.chat.sessionRailOrder`：卡片 id 的落定顺序，没提到的卡（新接入的、或本轮
 *   才第一次有数据的卡）排在后面并按接入顺序 —— 新卡不需要谁去登记就默认在尾部；
 * - `wave.chat.sessionRailHidden`：被用户「⋯ › 隐藏这张卡」收掉的卡 id。
 *
 * 两张都沿用「默认值（空数组）就删键」：本地不留空数组，存量用户的 localStorage 保持
 * 干净。跨窗口靠 `storage` 事件、同一页面靠自己的 listeners（规范不让同一次写入触发
 * 自己的 storage 事件）。
 *
 * 排序只动顺序、隐藏只动可见性，两者互不修改对方的偏好：恢复一张卡不会把它挪到
 * 尾部 —— 它在 `order` 里的位置一直留着（`move` 写回时跳过隐藏的槽位）。
 */

import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export const SESSION_RAIL_ORDER_KEY = "wave.chat.sessionRailOrder";
export const SESSION_RAIL_HIDDEN_KEY = "wave.chat.sessionRailHidden";

interface ArrayPreference {
  read: () => string[];
  write: (value: string[]) => void;
  subscribe: (listener: (value: string[]) => void) => () => void;
}

/**
 * 一颗以 id 数组表达的偏好。读的时候滤掉坏数据（非数组、非字符串项）—— 这一层出错
 * 的代价只是整列顺序回到默认，不值得让一个手改过的 localStorage 打死功能。
 */
function createArrayPreference(key: string): ArrayPreference {
  const listeners = new Set<(value: string[]) => void>();

  const read = (): string[] => {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is string => typeof item === "string");
    } catch {
      return [];
    }
  };

  const write = (value: string[]): void => {
    // 去重保留首次出现的顺序：同一张卡出现两次会让换位落在错误的槽位。
    const normalized = [...new Set(value)];
    try {
      if (normalized.length === 0) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, JSON.stringify(normalized));
      }
    } catch {
      // 隐私模式 / 配额满：偏好退化成「只在本次页面有效」，功能本身不受影响。
    }
    // 同一页面写 localStorage 不会触发自己的 storage 事件（规范如此），所以这里
    // 手动通知本页的订阅者；跨窗口那一份由下面的 storage 监听补齐。
    listeners.forEach((listener) => listener(normalized));
  };

  /** 只订阅这一颗 key：clear() 之类的写入 key 为 null，也要当作可能的变化处理。 */
  const subscribe = (listener: (value: string[]) => void): (() => void) => {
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

const orderPreference = createArrayPreference(SESSION_RAIL_ORDER_KEY);
const hiddenPreference = createArrayPreference(SESSION_RAIL_HIDDEN_KEY);

export const readSessionRailOrder = (): string[] => orderPreference.read();
export const writeSessionRailOrder = (value: string[]): void =>
  orderPreference.write(value);
export const subscribeSessionRailOrder = (
  listener: (value: string[]) => void,
): (() => void) => orderPreference.subscribe(listener);

export const readSessionRailHidden = (): string[] => hiddenPreference.read();
export const writeSessionRailHidden = (value: string[]): void =>
  hiddenPreference.write(value);
export const subscribeSessionRailHidden = (
  listener: (value: string[]) => void,
): (() => void) => hiddenPreference.subscribe(listener);

/**
 * 一个 child 的排序/隐藏键。卡（SessionRailCard）与旧的块（SessionRailSection）都有
 * `id`，所以这里不判组件类型 —— 判据只有「props.id 是不是字符串」，拿不到 id 的
 * 元素（纯展示节点）不参与排序也不可隐藏。
 */
export function sessionRailChildId(child: ReactNode): string | undefined {
  if (!isValidElement(child)) return undefined;
  const props = child.props as { id?: unknown };
  return typeof props.id === "string" ? props.id : undefined;
}

/** 列里当前这批 child 的 id，按接入顺序（含被隐藏的卡，位置信息要用到）。 */
export function collectSessionRailIds(children: ReactNode): string[] {
  return Children.toArray(children).flatMap((child) => {
    const id = sessionRailChildId(child);
    return id === undefined ? [] : [id];
  });
}

/**
 * 按 `order` 排：点到的按 order 的先后，`order` 里没提到的排在后面并保持接入顺序
 * （新卡默认在尾部），没有 id 的元素保持相对顺序排在最后。
 */
export function sortSessionRailChildren(
  children: ReactNode,
  order: string[],
): ReactNode[] {
  const items = Children.toArray(children);
  // 空偏好走原样返回：首次接入的列不该被这里重排一遍。
  if (order.length === 0) return items;

  // 重复 id 取第一次出现的名次（Array.prototype.sort 稳定，不会打乱同名词条）。
  const rank = new Map<string, number>();
  order.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });

  const ranked: Array<{ rank: number; child: ReactNode }> = [];
  const unlisted: ReactNode[] = [];
  const anonymous: ReactNode[] = [];
  for (const child of items) {
    const id = sessionRailChildId(child);
    const childRank = id === undefined ? undefined : rank.get(id);
    if (childRank !== undefined) {
      ranked.push({ rank: childRank, child });
    } else if (id === undefined) {
      anonymous.push(child);
    } else {
      unlisted.push(child);
    }
  }
  ranked.sort((a, b) => a.rank - b.rank);
  return [...ranked.map((entry) => entry.child), ...unlisted, ...anonymous];
}

/** 滤掉被隐藏的 child；没有 id 的元素不会被隐藏掉（没有可勾选的键）。 */
export function filterHiddenSessionRailChildren(
  children: ReactNode,
  hidden: string[],
): ReactNode[] {
  const items = Children.toArray(children);
  if (hidden.length === 0) return items;
  const hiddenIds = new Set(hidden);
  return items.filter((child) => {
    const id = sessionRailChildId(child);
    return id === undefined || !hiddenIds.has(id);
  });
}

/**
 * 此刻真被这一列藏起来的张数。用「当前 children ∩ hidden」而不是 hidden.length：
 * 偏好里留着的旧 id（卡这轮没数据、或已经不上屏了）不该算进「已隐藏 N 张」。
 */
export function countHiddenSessionRailChildren(
  children: ReactNode,
  hidden: string[],
): number {
  const hiddenIds = new Set(hidden);
  return Children.toArray(children).filter((child) => {
    const id = sessionRailChildId(child);
    return id !== undefined && hiddenIds.has(id);
  }).length;
}

export interface SessionRailLayout {
  /** 落盘的顺序偏好（空数组 = 按接入顺序）。 */
  order: string[];
  /** 落盘的隐藏偏好。 */
  hidden: string[];
  /** 收掉一张卡；重复隐藏同一张不会入列两次。 */
  hide: (id: string) => void;
  /** 恢复：清空隐藏偏好（写空数组 = 删键），各卡回到它在 order 里的位置。 */
  showAll: () => void;
  /** 与相邻卡换位，-1 上移、1 下移；换完立刻落盘。 */
  move: (id: string, direction: -1 | 1) => void;
}

/**
 * 列的顺序 + 隐藏偏好。
 *
 * `currentIds` 传**此刻列里这批卡的 id（接入顺序）**：换位需要知道相邻的是谁 —— 只凭
 * 落盘的 order 排不动（默认是空数组，第一张卡上哪找兄弟）。它只是换位的上下文，不落盘；
 * 隐藏的卡在这一步被排除，所以「上移 / 下移」换的是**可视的**相邻卡。
 */
export function useSessionRailLayout(
  currentIds: string[] = [],
): SessionRailLayout {
  const [order, setOrder] = useState<string[]>(readSessionRailOrder);
  const [hidden, setHidden] = useState<string[]>(readSessionRailHidden);

  useEffect(() => subscribeSessionRailOrder(setOrder), []);
  useEffect(() => subscribeSessionRailHidden(setHidden), []);

  // 渲染期写 ref 只是跟随最新值（换位读它当上下文），不承担「在飞锁」语义：不需要
  // 额外的 effect 复位，所以也不会被 props 变化的中间帧清掉。
  const idsRef = useRef(currentIds);
  idsRef.current = currentIds;

  const hide = useCallback((id: string) => {
    const current = readSessionRailHidden();
    if (current.includes(id)) return;
    writeSessionRailHidden([...current, id]);
  }, []);

  const showAll = useCallback(() => {
    writeSessionRailHidden([]);
  }, []);

  const move = useCallback((id: string, direction: -1 | 1) => {
    const stored = readSessionRailOrder();
    const hiddenIds = readSessionRailHidden();
    const visible = idsRef.current.filter(
      (entry) => !hiddenIds.includes(entry),
    );
    // 落定顺序 = order 里点到的（按 order）+ 本轮新出现的（追加在尾部）。
    const sequence = [
      ...stored.filter((entry) => visible.includes(entry)),
      ...visible.filter((entry) => !stored.includes(entry)),
    ];
    const from = sequence.indexOf(id);
    if (from === -1) return;
    const to = from + direction;
    if (to < 0 || to >= sequence.length) return;
    const neighbour = sequence[to];
    const moving = sequence[from];
    if (neighbour === undefined || moving === undefined) return;
    sequence[to] = moving;
    sequence[from] = neighbour;

    // 写回原来的槽位：只填「可视 id 占的那几格」，隐藏的卡留在原位 —— 否则隐藏过的
    // 卡一恢复就掉到尾部（spec 场景 21「按原顺序回来」）。
    const next: string[] = [];
    let cursor = 0;
    for (const entry of stored) {
      if (visible.includes(entry)) {
        const replacement = sequence[cursor];
        cursor += 1;
        if (replacement !== undefined) next.push(replacement);
      } else {
        next.push(entry);
      }
    }
    next.push(...sequence.slice(cursor));
    writeSessionRailOrder(next);
  }, []);

  return { order, hidden, hide, showAll, move };
}
