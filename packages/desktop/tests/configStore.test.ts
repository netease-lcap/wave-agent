import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  files: new Map<string, string>(),
}));

vi.mock("fs", () => ({
  readFileSync: vi.fn((p: string) => {
    const data = h.files.get(p);
    if (data === undefined) {
      const err = new Error(
        `ENOENT: no such file or directory, open '${p}'`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return data;
  }),
  writeFileSync: vi.fn((p: string, data: string) => {
    h.files.set(p, data);
  }),
  renameSync: vi.fn((from: string, to: string) => {
    h.files.set(to, h.files.get(from) ?? "");
    h.files.delete(from);
  }),
  mkdirSync: vi.fn(),
}));

import { ConfigStore } from "../src/main/configStore";

const STORE_PATH = "/mock-userData/wave-desktop.json";

beforeEach(() => {
  h.files.clear();
});

describe("ConfigStore", () => {
  it("starts with no local configuration when the file does not exist", () => {
    const store = new ConfigStore(STORE_PATH);
    // 用户偏好（语言/上下文长度/自动记忆）不落本存储——它们的唯一落点是用户级
    // ~/.wave/settings.json（spec agent-config「用户偏好的落点」）。
    expect(store.getConfiguration()).toEqual({});
    expect(store.getRecentWorkdirs()).toEqual([]);
  });

  it("starts fresh when the file is corrupt", () => {
    h.files.set(STORE_PATH, "not-json{{{");
    const store = new ConfigStore(STORE_PATH);
    expect(store.getConfiguration()).toEqual({});
    expect(store.getRecentWorkdirs()).toEqual([]);
  });

  it("never invents a language default (settings.json is the only source)", () => {
    const store = new ConfigStore(STORE_PATH);
    expect(store.getConfiguration().language).toBeUndefined();
  });

  it("persists configuration across instances", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setConfiguration({ serverUrl: "https://m1.example.com" });

    const reloaded = new ConfigStore(STORE_PATH);
    expect(reloaded.getConfiguration()).toEqual({
      serverUrl: "https://m1.example.com",
    });
  });

  it("merge-updates configuration: absent fields keep their stored value", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setConfiguration({
      serverUrl: "https://a.example.com",
      language: "zh-CN",
    });
    store.setConfiguration({ language: "en-US" });

    expect(store.getConfiguration()).toEqual({
      serverUrl: "https://a.example.com",
      language: "en-US",
    });
  });

  it("does not mutate the stored configuration through the returned copy", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setConfiguration({ serverUrl: "https://m1.example.com" });
    store.getConfiguration().serverUrl = "tampered";
    expect(store.getConfiguration().serverUrl).toBe("https://m1.example.com");
  });

  it("pushes new workdir to the front of the recent list and deduplicates", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "local", path: "/a" });
    store.addRecentWorkdir({ host: "local", path: "/b" });
    store.addRecentWorkdir({ host: "local", path: "/a" });

    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "/a" },
      { host: "local", path: "/b" },
    ]);
  });

  it("caps the recent list at 10 entries", () => {
    const store = new ConfigStore(STORE_PATH);
    for (let i = 0; i < 12; i++) {
      store.addRecentWorkdir({ host: "local", path: `/dir-${i}` });
    }
    const recents = store.getRecentWorkdirs();
    expect(recents).toHaveLength(10);
    expect(recents[0]).toEqual({ host: "local", path: "/dir-11" });
    expect(recents[9]).toEqual({ host: "local", path: "/dir-2" });
  });

  it("keeps per-host recents separate: the same path on two hosts are distinct entries", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "local", path: "/repo" });
    store.addRecentWorkdir({ host: "devbox", path: "/repo" });
    store.addRecentWorkdir({ host: "local", path: "/other" });

    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "/other" },
      { host: "devbox", path: "/repo" },
      { host: "local", path: "/repo" },
    ]);
    expect(store.getRecentWorkdirsForHost("local")).toEqual([
      "/other",
      "/repo",
    ]);
    expect(store.getRecentWorkdirsForHost("devbox")).toEqual(["/repo"]);
    expect(store.getRecentWorkdirsForHost("nonexistent")).toEqual([]);
  });

  it("removeRecentWorkdir filters the entry out and persists", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "local", path: "/a" });
    store.addRecentWorkdir({ host: "local", path: "/b" });
    store.removeRecentWorkdir({ host: "local", path: "/a" });

    expect(store.getRecentWorkdirs()).toEqual([{ host: "local", path: "/b" }]);
    expect(new ConfigStore(STORE_PATH).getRecentWorkdirs()).toEqual([
      { host: "local", path: "/b" },
    ]);
  });

  it("removeRecentWorkdir only removes the entry matching (host, path)", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "local", path: "/repo" });
    store.addRecentWorkdir({ host: "devbox", path: "/repo" });
    store.removeRecentWorkdir({ host: "devbox", path: "/repo" });

    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "/repo" },
    ]);
  });

  it("setRecentWorkdirsForHost mirrors the machine's list for that host only", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "local", path: "/work" });
    store.addRecentWorkdir({ host: "devbox", path: "/stale" });
    store.addRecentWorkdir({ host: "devbox", path: "/repo" });

    // The machine reported two directories, in its own order, and no longer
    // has the stale one (spec core/recent-workdirs.md).
    store.setRecentWorkdirsForHost("devbox", ["/repo", "/other"]);

    expect(store.getRecentWorkdirsForHost("devbox")).toEqual([
      "/repo",
      "/other",
    ]);
    expect(store.getRecentWorkdirsForHost("local")).toEqual(["/work"]);
  });

  it("drops non-string entries from a corrupted recentWorkdirs array", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        recentWorkdirs: ["/ok", 42, null, "/also-ok"],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "/ok" },
      { host: "local", path: "/also-ok" },
    ]);
  });

  it("migrates legacy plain-string recents to local-host refs on load", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        recentWorkdirs: ["/legacy"],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "/legacy" },
    ]);
  });

  it("treats C:\\a and C:/a as the same local workdir", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "local", path: "C:\\Users\\foo" });
    store.addRecentWorkdir({ host: "local", path: "C:/Users/foo" });
    store.addRecentWorkdir({ host: "local", path: "C:\\Users\\foo\\" });

    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "C:\\Users\\foo" },
    ]);
  });

  it("merges pre-existing duplicates that differ only in slash style on load", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        recentWorkdirs: [
          { host: "local", path: "C:\\Users\\foo" },
          { host: "local", path: "C:/Users/foo" },
          { host: "local", path: "D:/other" },
        ],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "C:\\Users\\foo" },
      { host: "local", path: "D:\\other" },
    ]);
  });

  it("keeps remote POSIX paths untouched", () => {
    const store = new ConfigStore(STORE_PATH);
    store.addRecentWorkdir({ host: "devbox", path: "/home/dev/repo" });
    expect(store.getRecentWorkdirs()).toEqual([
      { host: "devbox", path: "/home/dev/repo" },
    ]);
  });

  // ── Session index ──────────────────────────────────────────────

  it("starts with empty session index", () => {
    const store = new ConfigStore(STORE_PATH);
    expect(store.getSessionIndex()).toEqual([]);
  });

  it("drops entries without sessionId from corrupted sessions array", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        recentWorkdirs: [],
        sessions: [
          {
            sessionId: "ok",
            title: "T",
            workdir: "/a",
            cwd: "/a",
            lastActiveAt: 1,
          },
          null,
          { title: "no id" },
          42,
        ],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getSessionIndex()).toEqual([
      {
        sessionId: "ok",
        title: "T",
        workdir: "/a",
        cwd: "/a",
        createdAt: 1,
        lastActiveAt: 1,
        host: "local",
      },
    ]);
  });

  it("backfills createdAt from lastActiveAt for legacy entries", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        recentWorkdirs: [],
        sessions: [
          {
            sessionId: "legacy",
            title: "T",
            workdir: "/a",
            cwd: "/a",
            lastActiveAt: 1234,
          },
          {
            sessionId: "current",
            title: "T",
            workdir: "/a",
            cwd: "/a",
            createdAt: 100,
            lastActiveAt: 5678,
          },
        ],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    const index = store.getSessionIndex();
    expect(index.find((e) => e.sessionId === "legacy")?.createdAt).toBe(1234);
    expect(index.find((e) => e.sessionId === "current")?.createdAt).toBe(100);
  });

  it("upsertSession adds a new session and persists", () => {
    const store = new ConfigStore(STORE_PATH);
    const entry = {
      sessionId: "s1",
      title: "Fix the bug",
      workdir: "/repo",
      cwd: "/repo",
      createdAt: 1000,
      lastActiveAt: 1000,
      host: "local",
    };
    store.upsertSession(entry);

    expect(store.getSessionIndex()).toEqual([{ ...entry, host: "local" }]);
    expect(new ConfigStore(STORE_PATH).getSessionIndex()).toEqual([
      { ...entry, host: "local" },
    ]);
  });

  it("upsertSession keeps an explicit remote host", () => {
    const store = new ConfigStore(STORE_PATH);
    store.upsertSession({
      sessionId: "s1",
      title: "Remote session",
      workdir: "/repo",
      cwd: "/repo",
      createdAt: 1000,
      lastActiveAt: 1000,
      host: "devbox",
    });

    expect(store.getSessionIndex()[0].host).toBe("devbox");
  });

  it("normalizes a local session's paths to one slash style", () => {
    const store = new ConfigStore(STORE_PATH);
    // A worktree session's repo root is spelled the way `git worktree list`
    // printed it (`C:/…` on Windows), unlike a plain open's `C:\…`.
    store.upsertSession({
      sessionId: "wt",
      title: "Worktree session",
      workdir: "C:/Users/foo/repo",
      cwd: "C:/Users/foo/repo/.wave/worktrees/x",
      createdAt: 1,
      lastActiveAt: 1,
      host: "local",
      worktree: {
        path: "C:/Users/foo/repo/.wave/worktrees/x",
        branch: "main",
        baseBranch: "main",
        repoRoot: "C:/Users/foo/repo",
      },
    });

    expect(store.getSessionIndex()[0]).toEqual({
      sessionId: "wt",
      title: "Worktree session",
      host: "local",
      workdir: "C:\\Users\\foo\\repo",
      cwd: "C:\\Users\\foo\\repo\\.wave\\worktrees\\x",
      createdAt: 1,
      lastActiveAt: 1,
      worktree: {
        path: "C:\\Users\\foo\\repo\\.wave\\worktrees\\x",
        branch: "main",
        baseBranch: "main",
        repoRoot: "C:\\Users\\foo\\repo",
      },
    });
  });

  it("normalizes legacy session paths that differ only in slash style on load", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        recentWorkdirs: [],
        sessions: [
          {
            sessionId: "wt",
            title: "Worktree session",
            host: "local",
            workdir: "C:/Users/foo/repo",
            cwd: "C:/Users/foo/repo",
            createdAt: 1,
            lastActiveAt: 1,
          },
          {
            sessionId: "plain",
            title: "Plain session",
            host: "local",
            workdir: "C:\\Users\\foo\\repo",
            cwd: "C:\\Users\\foo\\repo",
            createdAt: 2,
            lastActiveAt: 2,
          },
        ],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    // Both entries now name the same directory, so the host clusters them into
    // one sidebar group instead of two identically named ones.
    expect(store.getSessionIndex().map((e) => e.workdir)).toEqual([
      "C:\\Users\\foo\\repo",
      "C:\\Users\\foo\\repo",
    ]);
  });

  it("leaves a remote session's POSIX path untouched", () => {
    const store = new ConfigStore(STORE_PATH);
    store.upsertSession({
      sessionId: "s1",
      title: "Remote session",
      workdir: "/home/dev/repo",
      cwd: "/home/dev/repo",
      createdAt: 1,
      lastActiveAt: 1,
      host: "devbox",
    });

    expect(store.getSessionIndex()[0]).toMatchObject({
      workdir: "/home/dev/repo",
      cwd: "/home/dev/repo",
    });
  });

  it("upsertSession updates an existing session by sessionId", () => {
    const store = new ConfigStore(STORE_PATH);
    store.upsertSession({
      sessionId: "s1",
      title: "Old title",
      workdir: "/repo",
      cwd: "/repo",
      createdAt: 1000,
      lastActiveAt: 1000,
      host: "local",
    });
    store.upsertSession({
      sessionId: "s1",
      title: "New title",
      workdir: "/repo",
      cwd: "/repo",
      createdAt: 1000,
      lastActiveAt: 2000,
      host: "local",
    });

    expect(store.getSessionIndex()).toHaveLength(1);
    expect(store.getSessionIndex()[0].title).toBe("New title");
    expect(store.getSessionIndex()[0].lastActiveAt).toBe(2000);
  });

  it("upsertSession stores worktree info when provided", () => {
    const store = new ConfigStore(STORE_PATH);
    const entry = {
      sessionId: "s1",
      title: "WT session",
      workdir: "/repo",
      cwd: "/repo/.wave/worktrees/feat",
      createdAt: 1000,
      lastActiveAt: 1000,
      host: "local",
      worktree: {
        path: "/repo/.wave/worktrees/feat",
        branch: "worktree-feat",
        baseBranch: "origin/main",
        repoRoot: "/repo",
      },
    };
    store.upsertSession(entry);
    expect(store.getSessionIndex()[0].worktree).toEqual(entry.worktree);
  });

  it("touchSession updates lastActiveAt", () => {
    const store = new ConfigStore(STORE_PATH);
    store.upsertSession({
      sessionId: "s1",
      title: "T",
      workdir: "/a",
      cwd: "/a",
      createdAt: 100,
      lastActiveAt: 100,
      host: "local",
    });
    store.touchSession("s1", 999);
    expect(store.getSessionIndex()[0].lastActiveAt).toBe(999);
  });

  it("touchSession is a no-op for unknown sessionId", () => {
    const store = new ConfigStore(STORE_PATH);
    store.touchSession("nonexistent", 999);
    expect(store.getSessionIndex()).toEqual([]);
  });

  it("removeSession removes and returns the entry", () => {
    const store = new ConfigStore(STORE_PATH);
    const entry = {
      sessionId: "s1",
      title: "T",
      workdir: "/a",
      cwd: "/a",
      createdAt: 100,
      lastActiveAt: 100,
      host: "local",
    };
    store.upsertSession(entry);
    const removed = store.removeSession("s1");

    expect(removed).toEqual({ ...entry, host: "local" });
    expect(store.getSessionIndex()).toEqual([]);
  });

  it("removeSession returns undefined for unknown sessionId", () => {
    const store = new ConfigStore(STORE_PATH);
    expect(store.removeSession("nonexistent")).toBeUndefined();
  });

  it("removeSession persists the removal", () => {
    const store = new ConfigStore(STORE_PATH);
    store.upsertSession({
      sessionId: "s1",
      title: "T",
      workdir: "/a",
      cwd: "/a",
      createdAt: 100,
      lastActiveAt: 100,
      host: "local",
    });
    store.removeSession("s1");
    expect(new ConfigStore(STORE_PATH).getSessionIndex()).toEqual([]);
  });

  it("returned copies do not mutate the store", () => {
    const store = new ConfigStore(STORE_PATH);
    store.upsertSession({
      sessionId: "s1",
      title: "Original",
      workdir: "/a",
      cwd: "/a",
      createdAt: 100,
      lastActiveAt: 100,
      host: "local",
    });
    store.getSessionIndex()[0].title = "tampered";
    expect(store.getSessionIndex()[0].title).toBe("Original");
  });

  // ── Theme preference ────────────────────────────────────────────

  it("defaults the theme source to following the system", () => {
    const store = new ConfigStore(STORE_PATH);
    expect(store.getThemeSource()).toBe("system");
  });

  it("persists the theme source across instances", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setThemeSource("dark");
    expect(store.getThemeSource()).toBe("dark");
    expect(new ConfigStore(STORE_PATH).getThemeSource()).toBe("dark");
  });

  it("falls back to system for a corrupt theme value on disk", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        theme: "neon",
        recentWorkdirs: [],
        sessions: [],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getThemeSource()).toBe("system");
  });

  // ── Update channel ─────────────────────────────────────────────

  it("defaults the update channel to stable", () => {
    const store = new ConfigStore(STORE_PATH);
    expect(store.getUpdateChannel()).toBe("stable");
  });

  it("persists the update channel across instances", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setUpdateChannel("beta");
    expect(store.getUpdateChannel()).toBe("beta");
    expect(new ConfigStore(STORE_PATH).getUpdateChannel()).toBe("beta");
  });

  it("falls back to stable for a corrupt update channel value on disk", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        theme: "system",
        updateChannel: "canary",
        recentWorkdirs: [],
        sessions: [],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getUpdateChannel()).toBe("stable");
  });

  // ── Keep awake (desktop-keep-awake.md 故事 1) ──────────────────

  it("defaults keep awake to off, with both refinements on", () => {
    // 总闸默认关是 spec 的硬要求（阻止系统休眠不能由应用默认替用户决定），
    // 两个细化项默认开只是「打开总开关后立刻可用」。
    const store = new ConfigStore(STORE_PATH);
    expect(store.getKeepAwakeSettings()).toEqual({
      enabled: false,
      whileWorking: true,
      onBattery: true,
    });
  });

  it("merge-updates keep awake settings: absent keys keep their stored value", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setKeepAwakeSettings({ enabled: true, onBattery: false });
    store.setKeepAwakeSettings({ whileWorking: false });

    const reloaded = new ConfigStore(STORE_PATH);
    expect(reloaded.getKeepAwakeSettings()).toEqual({
      enabled: true,
      whileWorking: false,
      onBattery: false,
    });
  });

  it("returns a copy of the keep awake settings, not the stored object", () => {
    const store = new ConfigStore(STORE_PATH);
    const settings = store.getKeepAwakeSettings();
    settings.enabled = true;

    expect(store.getKeepAwakeSettings().enabled).toBe(false);
  });

  it("falls back to the defaults for corrupt keep awake values on disk", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        configuration: {},
        theme: "system",
        keepAwakeEnabled: "yes",
        keepAwakeWhileWorking: 1,
        keepAwakeOnBattery: null,
        recentWorkdirs: [],
        sessions: [],
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getKeepAwakeSettings()).toEqual({
      enabled: false,
      whileWorking: true,
      onBattery: true,
    });
  });

  // ── Notification settings (desktop-notifications.md 故事 3) ─────
  //
  // 等级与提示音是桌面端本地偏好：落 wave-desktop.json（与主题 / 更新通道同档），
  // 不进 DesktopConfigData —— 那是 settings.json 的用户偏好载荷（场景 6）。

  const ALL_BANNER = {
    permission: "banner",
    question: "banner",
    idle: "banner",
  };

  it("defaults every channel to banner, the sound to system and draw-attention off", () => {
    const store = new ConfigStore(STORE_PATH);
    expect(store.getNotificationLevels()).toEqual(ALL_BANNER);
    expect(store.getNotificationSound()).toBe("system");
    // 「通知时提醒我」默认关，与 CC 桌面端的 dockBounceEnabled 同口径。
    expect(store.getNotificationDrawAttention()).toBe(false);
  });

  it("loads levels, sound and draw-attention from disk", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        notificationLevels: {
          permission: "banner",
          question: "mark",
          idle: "off",
        },
        notificationSound: "none",
        notificationDrawAttention: true,
      }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getNotificationLevels()).toEqual({
      permission: "banner",
      question: "mark",
      idle: "off",
    });
    expect(store.getNotificationSound()).toBe("none");
    expect(store.getNotificationDrawAttention()).toBe(true);
  });

  it("fills a channel missing on disk with its default and drops unknown keys", () => {
    h.files.set(
      STORE_PATH,
      JSON.stringify({ notificationLevels: { idle: "off", foo: "banner" } }),
    );
    const store = new ConfigStore(STORE_PATH);
    expect(store.getNotificationLevels()).toEqual({
      ...ALL_BANNER,
      idle: "off",
    });
  });

  it("a bad level resets only its own channel; the good ones keep theirs (per-key fallback)", () => {
    // 故事 3 评审 N1：整表回缺省会把同表里合法的 permission: "off" 一起抹回
    // banner —— 那正是把用户想关的通知弹出来。坏的那一类回缺省，好的不动。
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        notificationLevels: {
          permission: "off",
          question: "loud",
          idle: "mark",
        },
      }),
    );
    expect(new ConfigStore(STORE_PATH).getNotificationLevels()).toEqual({
      permission: "off",
      question: "banner",
      // idle 的 mark 同样被拒（下半段用例），回缺省 banner。
      idle: "banner",
    });
  });

  it.each([
    { name: "a non-object", raw: "off" },
    { name: "an array", raw: ["off"] },
  ])("falls back to all-banner for $name on disk", ({ raw }) => {
    h.files.set(STORE_PATH, JSON.stringify({ notificationLevels: raw }));
    expect(new ConfigStore(STORE_PATH).getNotificationLevels()).toEqual(
      ALL_BANNER,
    );
  });

  it("rejects「mark」for the idle channel (回合完成 only has banner / off)", () => {
    // 故事 3 场景 1：它不计角标、也不闪不弹，「仅标记」在它身上与「关闭」
    // 表现完全相同，所以落盘校验也拒绝 —— 否则旧版本写进来的值会留下一个
    // 没有效果的档位。
    h.files.set(
      STORE_PATH,
      JSON.stringify({ notificationLevels: { idle: "mark" } }),
    );
    expect(new ConfigStore(STORE_PATH).getNotificationLevels()).toEqual(
      ALL_BANNER,
    );
  });

  it.each([
    { name: "系统提示音", raw: "system", expected: "system" },
    { name: "无", raw: "none", expected: "none" },
    { name: "旧布尔 true（升级迁移）", raw: true, expected: "system" },
    { name: "旧布尔 false（升级迁移）", raw: false, expected: "none" },
    { name: "未知值", raw: "loud", expected: "system" },
  ])("reads the sound as $expected for $name on disk", ({ raw, expected }) => {
    h.files.set(STORE_PATH, JSON.stringify({ notificationSound: raw }));
    expect(new ConfigStore(STORE_PATH).getNotificationSound()).toBe(expected);
  });

  it.each([
    { name: "true", raw: true, expected: true },
    { name: "false", raw: false, expected: false },
    { name: "非布尔", raw: "yes", expected: false },
  ])(
    "reads draw-attention as $expected for $name on disk",
    ({ raw, expected }) => {
      h.files.set(
        STORE_PATH,
        JSON.stringify({ notificationDrawAttention: raw }),
      );
      expect(new ConfigStore(STORE_PATH).getNotificationDrawAttention()).toBe(
        expected,
      );
    },
  );

  it("setNotificationLevels merges: untouched channels keep their value", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setNotificationLevels({ idle: "off" });
    store.setNotificationLevels({ permission: "mark" });
    expect(store.getNotificationLevels()).toEqual({
      permission: "mark",
      question: "banner",
      idle: "off",
    });
  });

  it("persists levels and sound across instances into the local store only", () => {
    const store = new ConfigStore(STORE_PATH);
    store.setNotificationLevels({ question: "off" });
    store.setNotificationSound("none");
    store.setNotificationDrawAttention(true);
    const reloaded = new ConfigStore(STORE_PATH);
    expect(reloaded.getNotificationLevels()).toEqual({
      ...ALL_BANNER,
      question: "off",
    });
    expect(reloaded.getNotificationSound()).toBe("none");
    expect(reloaded.getNotificationDrawAttention()).toBe(true);
    // 落点是 wave-desktop.json 顶层键，与 updateChannel 同档……
    const onDisk = JSON.parse(h.files.get(STORE_PATH) ?? "{}");
    expect(onDisk.notificationLevels).toEqual({
      ...ALL_BANNER,
      question: "off",
    });
    expect(onDisk.notificationSound).toBe("none");
    expect(onDisk.notificationDrawAttention).toBe(true);
    // ……而不是 DesktopConfigData（settings.json 的用户偏好载荷，场景 6）。
    expect(reloaded.getConfiguration()).toEqual({});
  });

  it("returns a copy: mutating the result does not change the store", () => {
    const store = new ConfigStore(STORE_PATH);
    store.getNotificationLevels().idle = "off";
    expect(store.getNotificationLevels()).toEqual(ALL_BANNER);
  });
});

/**
 * 待清理 worktree 账本（spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」）。
 * 记录与会话索引分开存放，这里逐条钉住身份、状态迁移与落盘。
 */
describe("ConfigStore worktree removal ledger", () => {
  const target = {
    host: "local",
    path: "/mock-repo/.wave/worktrees/wt-a",
    branch: "worktree-wt-a",
    repoRoot: "/mock-repo",
  };

  it("records the write-ahead intent as 清理中 with no attempts yet", () => {
    const store = new ConfigStore(STORE_PATH);
    store.beginPendingWorktreeRemoval(target);

    expect(store.listPendingWorktreeRemovals()).toEqual([
      expect.objectContaining({
        path: target.path,
        branch: target.branch,
        repoRoot: target.repoRoot,
        state: "removing",
        attempts: 0,
      }),
    ]);
  });

  it("is keyed by (host, path): re-deleting the same target keeps one record", () => {
    const store = new ConfigStore(STORE_PATH);
    store.beginPendingWorktreeRemoval(target);
    store.beginPendingWorktreeRemoval(target);

    expect(store.listPendingWorktreeRemovals()).toHaveLength(1);
  });

  it("counts a failed attempt, keeps the reason and holds the record back", () => {
    const store = new ConfigStore(STORE_PATH);
    store.beginPendingWorktreeRemoval(target);

    store.failPendingWorktreeRemoval(
      "local",
      target.path,
      "目录仍在磁盘上",
      1000,
    );

    const [record] = store.listPendingWorktreeRemovals();
    expect(record.state).toBe("failed");
    expect(record.attempts).toBe(1);
    expect(record.lastError).toBe("目录仍在磁盘上");
    expect(record.nextAttemptAt).toBeGreaterThan(Date.now() + 500);
  });

  it("ignores a failure for a target it does not know", () => {
    const store = new ConfigStore(STORE_PATH);
    store.failPendingWorktreeRemoval("local", "/nowhere", "boom", 1000);
    expect(store.listPendingWorktreeRemovals()).toEqual([]);
  });

  it("drops the record once the directory is gone", () => {
    const store = new ConfigStore(STORE_PATH);
    store.beginPendingWorktreeRemoval(target);
    store.dropPendingWorktreeRemoval("local", target.path);
    expect(store.listPendingWorktreeRemovals()).toEqual([]);
  });

  it("survives a reload, and skips malformed entries instead of losing the ledger", () => {
    const store = new ConfigStore(STORE_PATH);
    store.beginPendingWorktreeRemoval(target);
    store.failPendingWorktreeRemoval("local", target.path, "占用", 1000);

    const onDisk = JSON.parse(h.files.get(STORE_PATH) ?? "{}");
    // 落点是 wave-desktop.json 的顶层键（与会话索引同级）。
    expect(onDisk.pendingWorktreeRemovals).toHaveLength(1);
    h.files.set(
      STORE_PATH,
      JSON.stringify({
        ...onDisk,
        pendingWorktreeRemovals: [
          ...onDisk.pendingWorktreeRemovals,
          null,
          { host: "local" },
          { host: "local", path: 5, branch: "b", repoRoot: "r" },
        ],
      }),
    );

    const reloaded = new ConfigStore(STORE_PATH);
    const records = reloaded.listPendingWorktreeRemovals();
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({
        state: "failed",
        attempts: 1,
        lastError: "占用",
      }),
    );
  });

  it("keeps a remote host's path exactly as given", () => {
    const store = new ConfigStore(STORE_PATH);
    store.beginPendingWorktreeRemoval({
      host: "devbox",
      path: "/home/u/repo/.wave/worktrees/wt-b",
      branch: "worktree-wt-b",
      repoRoot: "/home/u/repo",
    });

    const reloaded = new ConfigStore(STORE_PATH);
    expect(reloaded.listPendingWorktreeRemovals()).toEqual([
      expect.objectContaining({
        host: "devbox",
        path: "/home/u/repo/.wave/worktrees/wt-b",
      }),
    ]);
  });
});
