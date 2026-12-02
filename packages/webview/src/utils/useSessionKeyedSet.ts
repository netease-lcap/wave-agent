import { useCallback, useState } from "react";

/** 没有展开项时的空集合：同一个实例反复用，省掉每次渲染新建一个 Set。 */
const EMPTY: ReadonlySet<string> = new Set();

export interface SessionKeyedSet {
  /** 当前会话名下展开着的那些 key。 */
  keys: ReadonlySet<string>;
  /**
   * 改**当前会话**这一份。mutate 返回同一个集合表示这次什么都没变，不触发重渲染。
   */
  update: (mutate: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void;
  /** 把所有会话一起清空（关掉聚焦视图时用）。 */
  clearAll: () => void;
}

/**
 * 一份「只活在这一页里」的 key 集合，按会话分开记。
 *
 * 折叠卡与改动条的展开态都用它：切到别的对话再切回来，之前展开的仍是展开的
 * （spec ui/focus-view.md 场景 4）。它们不能留在列表组件的 state 里 —— 消息列表
 * 是按会话 id 重挂载的（ChatApp 里 key={currentSession.id}），放进去切一次就没了。
 * 刷新页面自然回到空：这份状态不落盘、不进设置，也不属于会话内容。
 *
 * 会话 id 还没铸出来的那一小段（新对话发第一条之前、刚挂载的页面）落在一个空桶上
 * —— 那时点开的卡不该因为「还没有 id」被丢掉。
 */
export function useSessionKeyedSet(
  sessionId: string | undefined,
): SessionKeyedSet {
  const [bySession, setBySession] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const bucket = sessionId ?? "";

  const update = useCallback(
    (mutate: (prev: ReadonlySet<string>) => ReadonlySet<string>) => {
      setBySession((prev) => {
        const before = prev.get(bucket) ?? EMPTY;
        const after = mutate(before);
        if (after === before) return prev;
        const next = new Map(prev);
        // 收起干净就把这一桶删掉：来回开合很多轮的长会话不必留一个空 Set。
        if (after.size === 0) next.delete(bucket);
        else next.set(bucket, after);
        return next;
      });
    },
    [bucket],
  );

  const clearAll = useCallback(() => {
    setBySession((prev) => (prev.size === 0 ? prev : new Map()));
  }, []);

  return { keys: bySession.get(bucket) ?? EMPTY, update, clearAll };
}
