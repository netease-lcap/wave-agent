/**
 * Harness for the real-host integration suite (Part B).
 *
 * Boots the *real* `DesktopHost` (real fs, real JSON-RPC, real `wave --stdio`
 * child process) and captures the host→webview message stream. Only the
 * Electron shell is stubbed — see the `realhost` project in vitest.config.ts.
 *
 * Also provides a throwaway local model server so a full turn
 * (sendMessage → CLI → model HTTP → streamed reply → webview message) can run
 * offline and deterministically instead of calling a real LLM.
 */

import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import type { BrowserWindow } from "electron";
import { longFormTempDir } from "../helpers/tempDir";
import { HOST_CHANNEL } from "../../src/main/channels";
import { ConfigStore } from "../../src/main/configStore";
import { DesktopHost } from "../../src/main/desktopHost";
import { LOCAL_HOST } from "../../src/main/sshHosts";

/**
 * Scratch root shared with the `realhost` project in `vitest.config.ts`. The
 * config derives
 * it from the long-form temp dir + the runner pid (so concurrent runs in
 * separate worktrees cannot wipe each other's HOME) and passes it down as
 * `WAVE_REALHOST_ROOT`; the worker's own pid differs, hence the env handoff.
 * The long form matters: an 8.3 short root (`C:\Users\LIUYIQ~1\...`) makes the
 * CLI child abort inside libuv's fs-event backend as soon as a watched
 * directory sees an event (see tests/helpers/tempDir.ts).
 */
export const REALHOST_ROOT =
  process.env.WAVE_REALHOST_ROOT ??
  path.join(longFormTempDir(), "wave-desktop-realhost");
export const REALHOST_HOME = path.join(REALHOST_ROOT, "home");
export const STORE_PATH = path.join(
  REALHOST_ROOT,
  "userData",
  "wave-desktop.json",
);

export const DIR_A = path.join(REALHOST_ROOT, "ws", "project-a");
export const DIR_B = path.join(REALHOST_ROOT, "ws", "project-b");

/** A host→webview message (shape is asserted per test). */
export type HostMessage = Record<string, unknown> & { command?: string };

/**
 * Wipe the throwaway HOME/userData and recreate the two workspaces. Returns
 * the realpath'd workdirs: the CLI encodes the session directory from the
 * resolved path, so tests must use the same form or transcript files land in
 * an unexpected bucket.
 */
export function resetRealHostState(): { dirA: string; dirB: string } {
  fs.rmSync(REALHOST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(REALHOST_HOME, { recursive: true });
  fs.mkdirSync(DIR_A, { recursive: true });
  fs.mkdirSync(DIR_B, { recursive: true });
  return {
    dirA: fs.realpathSync(DIR_A),
    dirB: fs.realpathSync(DIR_B),
  };
}

/**
 * `<HOME>/.wave/projects/<encoded workdir>` — mirrors the CLI's
 * `pathEncoder.encodeSync`: strip the drive letter (`C:`), strip the leading
 * separator, `/`→`-`, spaces→`_`. Dropping the drive letter matters on Windows:
 * without it the lookup never matches what the CLI wrote and every
 * transcript-based assertion silently sees an empty directory.
 */
export function projectDir(workdir: string): string {
  const encoded = workdir
    .replace(/^[a-zA-Z]:/, "")
    .replace(/^[/\\]/, "")
    .replace(/[/\\]/g, "-")
    .replace(/\s+/g, "_");
  return path.join(REALHOST_HOME, ".wave", "projects", encoded);
}

/** All transcript files for a workdir, newest last. */
export function transcriptFiles(workdir: string): string[] {
  const dir = projectDir(workdir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(dir, f));
}

/** Rewrite a transcript with a truncated tail (a killed append — PR #2137). */
export function truncateTranscriptTail(workdir: string): void {
  const files = transcriptFiles(workdir);
  const file = files[files.length - 1];
  const content = fs.readFileSync(file, "utf-8");
  fs.writeFileSync(
    file,
    `${content}{"type":"assistant","id":"cut-off","blocks":[{"type":"te`,
    "utf-8",
  );
}

/** Flat view of a `desktopSessionTree` push. */
export interface TreeSession {
  sessionId: string;
  title: string;
  workdir: string;
}

export interface RealHost {
  host: DesktopHost;
  store: ConfigStore;
  /** Every host→webview message, in order. */
  messages: HostMessage[];
  /** Messages with the given command. */
  of<M extends HostMessage = HostMessage>(command: string): M[];
  /** Latest message with the given command. */
  last<M extends HostMessage = HostMessage>(command: string): M | undefined;
  /** Messages containing a command, in order, resolved when it appears. */
  waitFor<M extends HostMessage = HostMessage>(
    command: string,
    opts?: { timeout?: number; predicate?: (m: M) => boolean },
  ): Promise<M>;
  /** Drop the recorded messages — call before an action so waits can't match a stale one. */
  clear(): void;
  /** The session the pane currently shows (undefined when unbound). */
  paneSessionId(paneId?: string): string | undefined;
  /** Sessions from the latest `desktopSessionTree`. */
  tree(): TreeSession[];
  /** Everything the host streamed into a pane (concatenated updateStreamingContent chunks). */
  streamedText(paneId?: string): string;
  /**
   * Run one real turn in a pane; resolves with the messages it produced.
   *
   * Gated on the pane's `setInitialState` still being in `messages` (it means
   * the pane is bound and its state has been pushed) — so calling `clear()`
   * right before a turn leaves nothing for the gate to match, and only a
   * message that re-pushes pane state (a session switch / restore, NOT a
   * rebuild: recreating an agent never re-sends it) can restore it.
   */
  turn(text: string, paneId?: string): Promise<HostMessage[]>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Unhandled-rejection guard
// ---------------------------------------------------------------------------

/**
 * The real CLI rejects in-flight RPCs with "Session not found" while it is
 * recreating a session (`updateConfig` → destroy + `Agent.create`), which the
 * host still triggers for login / logout — and `backgroundTasksChange`
 * notifications reach the host during that same window. Any host-side promise
 * that forgets a catch therefore surfaces here as an unhandled rejection (fatal
 * under Node's default policy), and the unit layer can never see it because
 * every RPC is mocked there.
 *
 * Plugin changes no longer recreate anything (they wait for `/reload-plugins`,
 * spec ecosystem/plugin.md「插件变更的就地重载」), so they are not a source of
 * this window anymore.
 *
 * The suite registers its own listener (so the leak survives long enough to be
 * reported) and fails the test for *any* rejection — there is no allow-list:
 * the one known leak (refreshWorkflowRuns) is fixed, so a new one must be red.
 * Vitest additionally fails the run on unhandled errors, since
 * `dangerouslyIgnoreUnhandledErrors` is NOT set in the integration config.
 */
const unexpectedRejections: unknown[] = [];

process.on("unhandledRejection", (reason) => {
  unexpectedRejections.push(reason);
});

/** Drops the rejections seen so far — call before the action under test. */
export function takeUnexpectedRejections(): unknown[] {
  return unexpectedRejections.splice(0, unexpectedRejections.length);
}

/** Call from `afterEach`: fails the test when the host leaked a rejection. */
export function assertNoUnexpectedRejections(): void {
  const leaked = takeUnexpectedRejections();
  if (leaked.length === 0) return;
  const details = leaked
    .map((r) => (r instanceof Error ? (r.stack ?? r.message) : String(r)))
    .join("\n---\n");
  throw new Error(
    `Unexpected unhandled rejection(s) from the host:\n${details}`,
  );
}

/**
 * Fail fast when the CLI this suite drives cannot start at all.
 *
 * `bin/wave-code.js` is only a launcher — the app graph lives in the
 * gitignored `dist/bundle/wave.mjs`, so a fresh worktree has the bin but no
 * bundle. Without this check every test first burns its full 30s
 * `waitFor("setInitialState")` timeout, and a missing build reads as
 * "this suite is just slow" instead of "the CLI was never built" (2026-12-04).
 */
function assertCliStartable(): void {
  // A wrapper (tests/integration/fixtures/stdioTee.cjs) keeps the real CLI in
  // its own env; when it is in play that is the process that has to exist.
  const cliPath = process.env.WAVE_STDIO_TEE_CLI ?? process.env.WAVE_CLI_PATH;
  if (!cliPath) return;
  // Only the workspace launcher (bin/wave-code.js) has a gitignored bundle
  // behind it; other shapes (an installed CLI, a third-party wrapper) are not
  // guessed at here — they fail through throwIfCliDied at runtime instead.
  const pkgDir = path.resolve(path.dirname(cliPath), "..");
  let name: string | undefined;
  try {
    name = (
      JSON.parse(
        fs.readFileSync(path.join(pkgDir, "package.json"), "utf-8"),
      ) as {
        name?: string;
      }
    ).name;
  } catch {
    name = undefined;
  }
  if (name !== "wave-code") return;
  const bundle = path.join(pkgDir, "dist", "bundle", "wave.mjs");
  if (fs.existsSync(bundle)) return;
  throw new Error(
    [
      "realhost 起不了 wave CLI，这个套件没法跑：",
      "  CLI = " + cliPath,
      "  启动器要加载的 bundle = " + bundle + "（不存在）",
      "在 worktree 里先跑 pnpm -F wave-code build —— 产物在 .gitignore 里，新 worktree 天生没有。",
    ].join("\n"),
  );
}

export function createRealHost(): RealHost {
  assertCliStartable();
  const store = new ConfigStore(STORE_PATH);
  const host = new DesktopHost(store);
  const messages: HostMessage[] = [];
  /**
   * pane → sessionId, kept OUTSIDE `messages` so it survives `clear()` (tests
   * clear the buffer between turns to keep waits unambiguous, but still need
   * to ask which session a pane shows).
   */
  const paneBindings = new Map<string, string | undefined>();
  /** Survives `clear()` for the same reason as `paneBindings`. */
  let focusedPane = "pane-1";
  const win = {
    webContents: {
      send: (channel: string, msg: unknown) => {
        if (channel !== HOST_CHANNEL) return;
        const m = msg as HostMessage;
        messages.push(m);
        if (m.command === "desktopPanes") {
          if (typeof m.focusedPaneId === "string")
            focusedPane = m.focusedPaneId;
          for (const p of m.panes as Array<{
            paneId: string;
            sessionId?: string;
          }>) {
            paneBindings.set(p.paneId, p.sessionId);
          }
        } else if (m.command === "updateCurrentSession") {
          paneBindings.set(
            m.paneId as string,
            (m.session as { id?: string } | undefined)?.id,
          );
        }
      },
    },
    isDestroyed: () => false,
    getContentSize: () => [1440, 900],
    // Presence probes the system-notification service reads (spec
    // desktop-notifications.md story 1). There is no display here: report the
    // "user is in front of the window" baseline so nothing is posted.
    isFocused: () => true,
    isVisible: () => true,
    isMinimized: () => false,
    show: () => {},
    focus: () => {},
    restore: () => {},
    // `setMainWindow` registers the focus listener that stops the attention
    // signals (story 4); no display here, so nothing to deliver.
    on: () => {},
  } as unknown as BrowserWindow;
  host.setMainWindow(win);

  const of = <M extends HostMessage = HostMessage>(command: string) =>
    messages.filter((m) => m.command === command) as M[];

  /**
   * 子进程一退出就立刻失败：否则「根本起不来」（缺产物、CLI 崩）会被 30s
   * 超时掩盖成「测试很慢」。宿主把 CLI 的 stderr 原样放进 error toast，
   * 直接把它抛出来比等超时有用得多。
   */
  const throwIfCliDied = (): void => {
    for (const m of messages) {
      if (m.command !== "showToast") continue;
      const toast = m.toast as { type?: string; message?: string } | undefined;
      if (toast?.type !== "error") continue;
      const text = toast.message ?? "";
      if (
        text.includes("初始化失败") ||
        text.includes("--stdio process exited")
      ) {
        throw new Error("wave CLI 没能起来，realhost 无法继续：\n" + text);
      }
    }
  };

  const waitUntil = async (
    label: string,
    predicate: () => boolean,
    opts: { timeout?: number } = {},
  ): Promise<void> => {
    const deadline = Date.now() + (opts.timeout ?? 30_000);
    while (Date.now() < deadline) {
      if (predicate()) return;
      throwIfCliDied();
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(
      `Timed out waiting for ${label}. Messages: ${JSON.stringify(messages.slice(-12), null, 2)}`,
    );
  };

  const waitFor = async <M extends HostMessage = HostMessage>(
    command: string,
    opts: { timeout?: number; predicate?: (m: M) => boolean } = {},
  ): Promise<M> => {
    const deadline = Date.now() + (opts.timeout ?? 30_000);
    for (;;) {
      const found = of<M>(command).find((m) => opts.predicate?.(m) ?? true);
      if (found) return found;
      throwIfCliDied();
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(
      `Timed out waiting for "${command}". Messages: ${JSON.stringify(messages.slice(-12), null, 2)}`,
    );
  };

  const focusedPaneId = () => focusedPane;

  const paneSessionId = (paneId?: string) =>
    paneBindings.get(paneId ?? focusedPaneId());

  const tree = (): TreeSession[] =>
    (
      (of("desktopSessionTree").at(-1)?.groups ?? []) as Array<{
        workdir: string;
        sessions: Array<{ sessionId: string; title: string }>;
      }>
    ).flatMap((g) =>
      g.sessions.map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        workdir: g.workdir,
      })),
    );

  const streamedText = (paneId?: string) =>
    messages
      .filter(
        (m) =>
          m.command === "updateStreamingContent" &&
          (paneId === undefined || m.paneId === paneId),
      )
      .map((m) => (m.chunk as string) ?? "")
      .join("");

  const turn = async (
    text: string,
    paneId?: string,
  ): Promise<HostMessage[]> => {
    await waitFor("setInitialState", {
      predicate: (m) => paneId === undefined || m.paneId === paneId,
    });
    const start = messages.length;
    await host.handleWebviewMessage({
      command: "sendMessage",
      text,
      ...(paneId ? { paneId } : {}),
    });
    await waitUntil("turn end", () =>
      messages
        .slice(start)
        .some(
          (m) =>
            m.command === "endStreaming" &&
            (paneId === undefined || m.paneId === paneId),
        ),
    );
    return messages.slice(start);
  };

  const clear = () => {
    messages.length = 0;
  };

  return {
    host,
    store,
    messages,
    of,
    // 泛型要跟着 `RealHost.last` 一起声明：写成非泛型箭头就没法按命令推出消息类型。
    last: <M extends HostMessage = HostMessage>(command: string) =>
      of<M>(command).at(-1),
    waitFor,
    clear,
    paneSessionId,
    tree,
    streamedText,
    turn,
    close: async () => {
      await host.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// Local model server — an OpenAI-compatible /chat/completions endpoint
// ---------------------------------------------------------------------------

export interface FakeModelServer {
  /** Point the CLI's gateway at this URL (see `useFakeModelEndpoint`). */
  baseURL: string;
  /** Raw request bodies the CLI sent (order = call order). */
  requests: Array<Record<string, unknown>>;
  /** Queue the text the model streams back; the last reply repeats. */
  reply(...texts: string[]): void;
  /**
   * 让**下一次**请求的回复变成一个工具调用（流式 `tool_calls` 增量）——
   * 档位相关的行为差异只有走到工具上才看得见：`bypassPermissions` 直接执行，
   * `default` 先弹确认卡。
   */
  toolCall(name: string, input: Record<string, unknown>): void;
  /**
   * 让**下一次**请求的回复挂住，直到 `release()` —— 用来造一个确定的「正在生成」
   * 窗口，测试不必靠 sleep 抢时序。
   */
  hold(): { release: () => void };
  /** Requests received so far that carried this substring in the payload. */
  sawRequest(match: string): boolean;
  close(): Promise<void>;
}

export async function startFakeModelServer(): Promise<FakeModelServer> {
  const requests: Array<Record<string, unknown>> = [];
  let replies: string[] = ["OK"];
  /** hold() 挂住的那一次回复：请求已记下，写出要等测试放行。 */
  let held: Promise<void> | undefined;
  let releaseHeld: (() => void) | undefined;
  /** 只对紧接着的那一次请求生效：工具结果回来后要落回文本回复，否则一轮跑不完。 */
  let nextTool: { name: string; input: Record<string, unknown> } | undefined;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      try {
        requests.push(JSON.parse(body) as Record<string, unknown>);
      } catch {
        requests.push({ raw: body });
      }
      const gate = held;
      held = undefined;
      if (gate) await gate;
      const text =
        replies.length > 1 ? (replies.shift() as string) : replies[0];
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const chunk = (delta: unknown, extra: Record<string, unknown> = {}) =>
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-realhost",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "test-model",
            choices: [{ index: 0, delta, finish_reason: null }],
            ...extra,
          })}\n\n`,
        );
      const tool = nextTool;
      nextTool = undefined;
      chunk({ role: "assistant", content: text });
      if (tool) {
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-realhost",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "test-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_realhost_0",
                      type: "function",
                      function: {
                        name: tool.name,
                        arguments: JSON.stringify(tool.input),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        chunk(
          {},
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        );
      } else {
        chunk(
          {},
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    reply: (...texts: string[]) => {
      replies = texts;
    },
    toolCall: (name: string, input: Record<string, unknown>) => {
      nextTool = { name, input };
    },
    hold: () => {
      held = new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
      return {
        release: () => {
          releaseHeld?.();
          releaseHeld = undefined;
        },
      };
    },
    sawRequest: (match: string) =>
      requests.some((r) => JSON.stringify(r).includes(match)),
    close: () => {
      // 用例失败时闸门可能还挂着：先放行，否则 server.close 会等那条连接。
      releaseHeld?.();
      releaseHeld = undefined;
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export { LOCAL_HOST };

// ---------------------------------------------------------------------------
// Gateway endpoint for the spawned CLI
// ---------------------------------------------------------------------------

/**
 * Point the real CLI at the fake model server.
 *
 * The host no longer forwards `apiKey`/`baseURL`/`headers` to the agent (the
 * host-side credential pipeline was removed — spec sso-auth「IDE 宿主不再有直连
 * 免登录旁路」), and it no longer sends a session-level `model` override either
 * (模型经 `/model` RPC 管理). So tests configure the gateway the way the CLI
 * supports it: `WAVE_API_KEY` / `WAVE_BASE_URL` / `WAVE_MODEL`, which
 * `StdioClient` passes to the `wave --stdio` child
 * (`{ ...process.env, ...env }`). The CLI's resolution chain reads them as the
 * lowest-priority fallback.
 *
 * Call from `beforeEach`; pair with `clearFakeModelEndpoint` in `afterEach`.
 */
export function useFakeModelEndpoint(baseURL: string): void {
  process.env.WAVE_API_KEY = "test-key";
  process.env.WAVE_BASE_URL = baseURL;
  process.env.WAVE_MODEL = "test-model";
  process.env.WAVE_FAST_MODEL = "test-model";
}

/** Drop the env vars set by `useFakeModelEndpoint` (no cross-suite leakage). */
export function clearFakeModelEndpoint(): void {
  delete process.env.WAVE_API_KEY;
  delete process.env.WAVE_BASE_URL;
  delete process.env.WAVE_MODEL;
  delete process.env.WAVE_FAST_MODEL;
}

/**
 * Drop the gateway credentials but keep the model selection. Use it to test the
 * unauthenticated path: with `clearFakeModelEndpoint` the CLI has no model
 * either and fails fast with "Agent configuration requires model", which
 * exercises a configuration error rather than the missing-credential behavior.
 */
export function clearFakeModelCredentials(): void {
  delete process.env.WAVE_API_KEY;
  delete process.env.WAVE_BASE_URL;
}
