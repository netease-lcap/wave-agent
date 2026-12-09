/**
 * Real-host integration suite (Part B) — session lifecycle.
 *
 * Every case drives the real DesktopHost against a real `wave --stdio` child
 * process and a real local model server, so it covers the cross-process seams
 * the webview e2e layer (mock host) cannot: JSON-RPC round trips, transcript
 * files on disk, and host↔CLI state convergence.
 *
 * Regressions guarded here (the webview-side halves live in `packages/webview/e2e`):
 *  - session restore from a real transcript, including a truncated tail (#2137)
 *  - deleting a session must not be revived by the Ctrl+Tab cycle (#2150)
 *  - multi-pane / multi-project sessions stay isolated (FR-031/FR-020)
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, realpathSync } from "fs";
import { execFileSync } from "child_process";
import * as path from "path";
import {
  assertNoUnexpectedRejections,
  clearFakeModelEndpoint,
  createRealHost,
  projectDir,
  resetRealHostState,
  startFakeModelServer,
  transcriptFiles,
  truncateTranscriptTail,
  useFakeModelEndpoint,
  type FakeModelServer,
  type RealHost,
} from "./realHostHarness";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let ctx: RealHost;
let model: FakeModelServer;
let dirA: string;
let dirB: string;

beforeEach(async () => {
  const dirs = resetRealHostState();
  dirA = dirs.dirA;
  dirB = dirs.dirB;
  model = await startFakeModelServer();
  model.reply("回复：A-OK");
  // Point the real CLI at the local model server — no real LLM, no network.
  useFakeModelEndpoint(model.baseURL);
  ctx = createRealHost();
});

afterEach(async () => {
  await ctx.close();
  await model.close();
  clearFakeModelEndpoint();
  assertNoUnexpectedRejections();
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

/**
 * 把 `dir` 变成一个带一棵**已存在**链接 worktree 的仓库 —— 「会话开在 worktree
 * 里」的现场（真机上由 worktree 勾选框或 `wave -w` 建，这里直接摆好）。
 */
function repoWithWorktree(dir: string): { repo: string; worktree: string } {
  git(dir, ["init", "-q", "."]);
  git(dir, [
    "-c",
    "user.email=probe@example.com",
    "-c",
    "user.name=probe",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  ]);
  const worktree = path.join(dir, ".wave", "worktrees", "fork-parent");
  git(dir, ["worktree", "add", "-q", "-b", "worktree-fork-parent", worktree]);
  return { repo: realpathSync(dir), worktree: realpathSync(worktree) };
}

/** `desktopReady` → pick a workdir → first real session bound to the pane. */
async function openProject(dir: string): Promise<void> {
  await ctx.host.handleWebviewMessage({ command: "desktopReady" });
  await ctx.host.handleWebviewMessage({
    command: "desktopSelectRecentWorkdir",
    path: dir,
    host: "local",
  });
  await ctx.waitFor("setInitialState");
}

describe("real host · session lifecycle", () => {
  it("boots the CLI and binds a real session to the pane", async () => {
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });

    // One unbound pane, no workdir — the launch placeholder.
    expect(ctx.of("desktopPanes")).toHaveLength(1);
    expect(ctx.paneSessionId()).toBeUndefined();
    expect(ctx.last("desktopWorkdirState")?.workdir).toBeUndefined();

    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: dirA,
      host: "local",
    });
    const state = await ctx.waitFor("setInitialState");
    const sessionId = (state.session as { id: string }).id;

    // The sessionId and workdir are the real CLI's answers to `initialize`.
    expect(sessionId).toMatch(UUID);
    expect(state.workdir).toBe(dirA);
    expect(state.messages).toEqual([]);
    expect(state.isAuthenticated).toBe(false);
    expect(ctx.paneSessionId()).toBe(sessionId);
  });

  it("runs a real turn: CLI → model HTTP → streamed reply → transcript on disk", async () => {
    await openProject(dirA);
    model.reply("这是真实回复。");

    await ctx.turn("你好");

    // The user message and the streamed assistant reply reached the webview.
    // The session also announces its on-demand tool catalog, which arrives as a
    // meta user message — only the non-meta push is the typed turn.
    const userPushes = ctx.of("appendMessage").filter((m) => {
      const message = m.message as { role?: string; isMeta?: boolean };
      return message.role === "user" && !message.isMeta;
    });
    expect(userPushes).toHaveLength(1);
    expect(JSON.stringify(userPushes[0].message)).toContain("你好");
    expect(ctx.streamedText()).toContain("这是真实回复。");
    expect(ctx.of("endStreaming").length).toBeGreaterThan(0);

    // The model received the user text (the request really left the process).
    expect(model.sawRequest("你好")).toBe(true);

    // …and the turn was flushed to a real transcript file. The catalog
    // announcement is persisted too and is flagged `isMeta`, so it is not a turn.
    const files = transcriptFiles(dirA);
    expect(files).toHaveLength(1);
    const lines = readFileSync(files[0], "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: "metadata", workdir: dirA });
    const turns = lines.filter((l) => l.role && !l.isMeta);
    expect(turns.map((l) => l.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(turns[0])).toContain("你好");
    expect(JSON.stringify(turns[1])).toContain("这是真实回复。");

    // The sidebar entry is derived from the real transcript's first message.
    const mine = ctx.tree().find((s) => s.sessionId === ctx.paneSessionId());
    expect(mine).toMatchObject({ title: "你好", workdir: dirA });
  });

  it("forks from a reply: the new conversation shows up in the sidebar tree", async () => {
    await openProject(dirA);
    await ctx.turn("会话一");
    const sourceId = ctx.paneSessionId() as string;
    expect(ctx.tree().find((s) => s.sessionId === sourceId)).toMatchObject({
      title: "会话一",
      workdir: dirA,
    });

    // 界面送上来的 messageId 就是转录里那条消息的 id（切点由 SDK 挪到轮末）。
    const turns = readFileSync(transcriptFiles(dirA)[0], "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.role && !l.isMeta);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    const anchorId = turns[1].id as string;
    // 转录里的消息 id 带 `msg-` 前缀，就是界面上那条消息的 id。
    expect(anchorId).toMatch(/^msg-[0-9a-f-]{36}$/);

    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "forkSession",
      messageId: anchorId,
      requestId: "fork-1",
    });
    await ctx.waitFor("forkResult", {
      predicate: (m) => m.requestId === "fork-1",
    });
    expect(ctx.last("forkResult")?.ok).toBe(true);

    // 侧边栏读的就是这份树：fork 完立刻多一条，同组排在最前面（createdAt 倒序）。
    const state = await ctx.waitFor("setInitialState", {
      predicate: (m) => {
        const id = (m.session as { id?: string } | undefined)?.id;
        return id !== undefined && id !== sourceId;
      },
    });
    const forkedId = (state.session as { id: string }).id;
    expect(ctx.tree().map((s) => s.sessionId)).toEqual([forkedId, sourceId]);
    expect(ctx.tree()[0]).toMatchObject({
      title: "会话一 (Branch)",
      workdir: dirA,
    });
    // 原对话原样留着，标题也不被 -Branch 覆盖。
    expect(ctx.tree()[1]).toMatchObject({ title: "会话一", workdir: dirA });

    // 索引落了盘（重启桌面端后侧边栏读的就是它），不是只活在内存里。
    expect(
      ctx.store.getSessionIndex().find((e) => e.sessionId === forkedId)?.title,
    ).toBe("会话一 (Branch)");

    // 界面已经切到新对话：历史正好停在那一轮末尾，标题栏也是同一个。
    const shown = (state.messages as Array<{ role: string; isMeta?: boolean }>)
      .filter((m) => !m.isMeta)
      .map((m) => m.role);
    expect(shown).toEqual(["user", "assistant"]);
    expect((state.session as { firstMessage?: string }).firstMessage).toBe(
      "会话一 (Branch)",
    );
  });

  it("forks a worktree session into its own worktree (spec commands/branch-command.md)", async () => {
    const { repo, worktree } = repoWithWorktree(dirB);

    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: worktree,
      host: "local",
    });
    await ctx.waitFor("setInitialState");
    await ctx.turn("会话一");

    const sourceId = ctx.paneSessionId() as string;
    const parentEntry = ctx.store
      .getSessionIndex()
      .find((e) => e.sessionId === sourceId);
    // 现场：会话起点是工作树路径（所以它「拥有」这棵树），分组仍是仓库根。
    expect(parentEntry?.worktree?.path).toBe(worktree);
    expect(parentEntry?.workdir).toBe(repo);

    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "forkSession",
      requestId: "fork-wt",
    });
    await ctx.waitFor("forkResult", {
      predicate: (m) => m.requestId === "fork-wt",
    });
    expect(ctx.last("forkResult")?.ok).toBe(true);

    const state = await ctx.waitFor("setInitialState", {
      predicate: (m) => {
        const id = (m.session as { id?: string } | undefined)?.id;
        return id !== undefined && id !== sourceId;
      },
    });
    const forkedId = (state.session as { id: string }).id;
    const forkEntry = ctx.store
      .getSessionIndex()
      .find((e) => e.sessionId === forkedId);

    // 派生会话有自己的树与临时分支 —— 删它不会带走源会话的目录（这是被修掉的
    // 那条数据丢失：两条会话曾经同时记着同一个 worktree 路径）。
    expect(forkEntry?.worktree?.path).not.toBe(worktree);
    expect(forkEntry?.workdir).toBe(repo);
    const forkPath = forkEntry?.worktree?.path ?? "";
    expect(forkPath.startsWith(path.join(repo, ".wave", "worktrees"))).toBe(
      true,
    );
    expect(existsSync(forkPath)).toBe(true);
    expect(forkEntry?.worktree?.branch).not.toBe("worktree-fork-parent");
    // 源会话那棵树原样留着，git 里两棵树都在。
    // 两侧都归一成 "/"：Windows 上 realpath 给反斜杠，而 `git worktree list`
    // 打印的是正斜杠，直接 toContain 会在 check-windows 上红。
    expect(existsSync(worktree)).toBe(true);
    const asPosix = (p: string): string => p.replace(/\\/g, "/");
    const listed = asPosix(git(repo, ["worktree", "list"]));
    expect(listed).toContain(asPosix(worktree));
    expect(listed).toContain(asPosix(forkPath));

    // 派生会话知道自己在新树上：一条用户看不见的提醒（spec 场景 7），说清未提交
    // 的改动没跟过来——模型最容易默认「我刚才改的文件还在」。
    const reminder = (
      state.messages as Array<{
        isMeta?: boolean;
        blocks?: Array<{ type: string; content?: string }>;
      }>
    )
      .filter((m) => m.isMeta === true)
      .flatMap((m) => m.blocks ?? [])
      .map((block) => block.content ?? "")
      .join("\n");
    expect(reminder).toContain(
      "forked from another session into a new git worktree",
    );
    expect(reminder).toContain("uncommitted changes");
  });

  it("forks while a turn is still generating: the original turn still finishes", async () => {
    await openProject(dirA);
    const sourceId = ctx.paneSessionId() as string;
    model.reply("原对话的回复。");
    // 把这一次回复挂住，造一个**确定**的「正在生成」窗口 —— 不靠 sleep 抢时序。
    const held = model.hold();
    // 不 await：这一轮的回复被闸门挂着，sendMessage 要等整轮结束才回。
    const sendPromise = ctx.host.handleWebviewMessage({
      command: "sendMessage",
      text: "你好",
    });
    const userPush = await ctx.waitFor("appendMessage", {
      predicate: (m) => {
        const message = m.message as { role?: string; isMeta?: boolean };
        return message.role === "user" && !message.isMeta;
      },
    });
    const messageId = (userPush.message as { id: string }).id;

    // 生成期间那颗 Fork 照常可点（spec ui/message-actions.md 故事 3 场景 8）。
    await ctx.host.handleWebviewMessage({
      command: "forkSession",
      messageId,
      requestId: "fork-streaming",
    });
    const result = await ctx.waitFor("forkResult", {
      predicate: (m) => m.requestId === "fork-streaming",
    });
    expect(result.ok).toBe(true);

    // 桌面端能同时持有两条会话：新会话被绑到这个 pane 上，原会话留在原处继续跑。
    await ctx.waitFor("setInitialState", {
      predicate: (m) => {
        const id = (m.session as { id?: string } | undefined)?.id;
        return id !== undefined && id !== sourceId;
      },
    });
    expect(ctx.paneSessionId()).not.toBe(sourceId);

    // 放行模型：原对话那一轮没有被中断，回复照常落进**它自己**的转录。
    held.release();
    await sendPromise;
    const deadline = Date.now() + 15_000;
    const readAll = () =>
      transcriptFiles(dirA).map((f) => readFileSync(f, "utf-8"));
    while (
      Date.now() < deadline &&
      !readAll().some((b) => b.includes("原对话的回复。"))
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const bodies = readAll();
    expect(bodies).toHaveLength(2);
    // 只有原会话收到那句回复 —— 它跑完了，且没有被截断。
    const withReply = bodies.filter((b) => b.includes("原对话的回复。"));
    expect(withReply).toHaveLength(1);
    expect(withReply[0]).toContain("你好");
    // 派生会话拿到的是复制到切点为止的那一段：有用户消息，没有之后才生成的回复。
    const forkedBody = bodies.find(
      (b) => !b.includes("原对话的回复。"),
    ) as string;
    expect(forkedBody).toContain("你好");
  });

  it("restores a historical session's context from its transcript", async () => {
    await openProject(dirA);
    await ctx.turn("第一条");
    const firstId = ctx.paneSessionId() as string;

    await ctx.host.handleWebviewMessage({ command: "newSession" });
    await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id !== firstId,
    });
    await ctx.turn("第二条");
    const secondId = ctx.paneSessionId() as string;
    expect(secondId).not.toBe(firstId);
    expect(ctx.tree().map((s) => s.sessionId)).toEqual([secondId, firstId]);

    // Switch back: the host spawns a fresh agent + real `restoreSession` RPC.
    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: dirA,
      sessionId: firstId,
    });
    const restored = await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id === firstId,
    });

    expect(ctx.paneSessionId()).toBe(firstId);
    const restoredMessages = JSON.stringify(restored.messages);
    expect(restoredMessages).toContain("第一条");
    expect(restoredMessages).toContain("回复：A-OK");
    expect(restoredMessages).not.toContain("第二条");
  });

  it("opens a long session on the whole list over the real RPC", async () => {
    await openProject(dirA);
    // 11 real turns × (user + assistant) = 22 display messages. The list is not
    // paged any more: opening the session again must hand the renderer the whole
    // list (spec ui/message-rendering-system.md「首屏就是整份列表，不分页」).
    for (let i = 1; i <= 11; i++) await ctx.turn(`第 ${String(i)} 条`);
    const longId = ctx.paneSessionId() as string;

    // Switch away and back, so the pane is served by a fresh agent + a real
    // `restoreSession` RPC (the list is built from that pull).
    await ctx.host.handleWebviewMessage({ command: "newSession" });
    await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id !== longId,
    });
    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: dirA,
      sessionId: longId,
    });
    const restored = await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id === longId,
    });

    const list = restored.messages as Array<{ id: string; isMeta?: boolean }>;
    // 整份列表：11 轮共 22 条显示消息，一条不少地进了首屏。列表本身也带着
    // 会话里的 isMeta 行（工具目录公告、启动钩子），它们在渲染前被过滤掉。
    expect(list.filter((m) => !m.isMeta)).toHaveLength(22);
    // 没有缺口、没有重复：从会话开头一直到最近一轮。
    expect(new Set(list.map((m) => m.id)).size).toBe(list.length);
    const serialized = JSON.stringify(list);
    expect(serialized).toContain("第 1 条");
    expect(serialized).toContain("第 11 条");
  });

  it("recovers a session whose transcript tail was cut off by a kill (#2137)", async () => {
    await openProject(dirA);
    await ctx.turn("截断前的消息");
    const id = ctx.paneSessionId() as string;

    // A new session to switch away to, then simulate a killed append (no
    // trailing newline, unparseable last line).
    await ctx.host.handleWebviewMessage({ command: "newSession" });
    await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id !== id,
    });
    truncateTranscriptTail(dirA);

    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: dirA,
      sessionId: id,
    });
    const restored = await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id === id,
    });

    // The truncated tail is dropped, the readable history survives — the
    // session is NOT reported as missing.
    expect(JSON.stringify(restored.messages)).toContain("截断前的消息");
    expect(ctx.store.getSessionIndex().some((e) => e.sessionId === id)).toBe(
      true,
    );
    expect(
      ctx
        .of("showToast")
        .some((m) => JSON.stringify(m.toast).includes("加载失败")),
    ).toBe(false);
  });

  it("never revives a deleted session through the Ctrl+Tab cycle (#2150)", async () => {
    await openProject(dirA);
    await ctx.turn("会话一");
    const firstId = ctx.paneSessionId() as string;

    await ctx.host.handleWebviewMessage({ command: "newSession" });
    await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id !== firstId,
    });
    await ctx.turn("会话二");
    const secondId = ctx.paneSessionId() as string;

    // Ctrl+Tab / Ctrl+Shift+Tab are Electron menu accelerators wired straight
    // to the host — not reachable from the webview harness.
    await ctx.host.activateAdjacentSession(1);
    await ctx.waitFor("setInitialState", {
      predicate: (m) => (m.session as { id?: string }).id === firstId,
    });
    expect(ctx.paneSessionId()).toBe(firstId);

    // Delete the session the frozen cycle order would return next…
    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: firstId,
    });
    await ctx.waitFor("desktopSessionTree", {
      predicate: (m) => !JSON.stringify(m.groups).includes(firstId),
    });
    expect(
      ctx.store.getSessionIndex().some((e) => e.sessionId === firstId),
    ).toBe(false);

    // …and press again: the deleted session must never come back.
    await ctx.host.activateAdjacentSession(1);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(ctx.paneSessionId()).not.toBe(firstId);
    expect(JSON.stringify(ctx.messages)).not.toContain(firstId);
    expect(
      ctx.store.getSessionIndex().some((e) => e.sessionId === firstId),
    ).toBe(false);
    expect(ctx.paneSessionId()).toBe(secondId);
  });

  it("keeps two panes on different projects isolated", async () => {
    await openProject(dirA);
    const turnA = await ctx.turn("A 项目消息");
    const idA = ctx.paneSessionId() as string;
    expect(JSON.stringify(turnA)).toContain("A 项目消息");

    await ctx.host.newSessionInNewPane();
    const panes = await ctx.waitFor("desktopPanes", {
      predicate: (m) => (m.panes as unknown[]).length === 2,
    });
    const pane2 = (panes.panes as Array<{ paneId: string }>).find(
      (p) => p.paneId !== "pane-1",
    )?.paneId as string;

    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: dirB,
      host: "local",
      paneId: pane2,
    });
    await ctx.waitFor("setInitialState", {
      predicate: (m) => m.paneId === pane2,
    });
    model.reply("B-REPLY");
    const turnB = await ctx.turn("B 项目消息", pane2);
    const idB = ctx.paneSessionId(pane2) as string;
    expect(JSON.stringify(turnB)).toContain("B-REPLY");

    // Two projects, two transcripts, two independent sessions.
    expect(idA).not.toBe(idB);
    expect(projectDir(dirA)).not.toBe(projectDir(dirB));
    expect(transcriptFiles(dirA)).toHaveLength(1);
    expect(transcriptFiles(dirB)).toHaveLength(1);
    expect(readFileSync(transcriptFiles(dirA)[0], "utf-8")).not.toContain(
      "B 项目消息",
    );
    expect(readFileSync(transcriptFiles(dirB)[0], "utf-8")).toContain(
      "B 项目消息",
    );
    // The second pane's turn touched only its own pane.
    expect(
      turnB.every((m) => m.paneId === undefined || m.paneId === pane2),
    ).toBe(true);

    // Focusing the other pane does not touch the first pane's binding.
    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: "pane-1",
    });
    await ctx.waitFor("desktopPanes", {
      predicate: (m) => m.focusedPaneId === "pane-1",
    });
    expect(ctx.paneSessionId("pane-1")).toBe(idA);
    expect(ctx.paneSessionId(pane2)).toBe(idB);
  });
});
