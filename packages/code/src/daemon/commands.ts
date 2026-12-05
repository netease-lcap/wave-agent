/**
 * `wave daemon` client subcommands — talk to the wave daemon's unix socket
 * (JSON-RPC over newline-delimited JSON) to create/destroy sessions, list
 * hosted sessions, inspect progress, inject messages, respond to pending
 * permission requests, abort in-flight message generation, and stop/restart
 * the daemon itself. When the daemon is not running (stopped / killed /
 * machine reboot), every subcommand except `stop` starts one on demand
 * (detached --daemon spawn, the local equivalent of the remote nohup
 * launcher) and retries the connection — once started the daemon stays
 * resident (it does not exit on idle), so a subcommand usually finds it up.
 * `stop` never auto-starts: with no daemon running it is an idempotent no-op.
 *
 * All subcommands are non-interactive: results go to stdout, diagnostics to
 * stderr, and every handler calls process.exit() itself (yargs would fall
 * through to the TUI otherwise). Every command connects to the fixed default
 * socket — `~/.wave/daemon.sock` on POSIX, its named-pipe form on Windows (see
 * ./socketPath.ts) — and no `--socket` override is offered, so the same commands
 * address this machine's daemon whether it hosts remote-background sessions or
 * the local delegation sessions the wave-daemon skill creates
 * (spec: daemon-command.md).
 *
 * Attach semantics: `initialize {workdir, restoreSessionId}` + `restoreSession`
 * re-attach to a live session in the daemon's in-memory registry, or reload a
 * transcript from disk under the current working directory. A session that is
 * nowhere (live registry or disk) silently starts a FRESH session under a
 * different id — the only reliable existence check is the `restoreSession`
 * rejection ("Session not found: <id>"), after which the junk fresh session
 * must be destroyed via the envelope sessionId returned by `initialize`.
 */

import { type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  execFileHidden,
  getGitMainRepoRoot,
  spawnHidden,
  getMessageContent,
  hasWorktreeCreateHook,
  loadMergedWaveConfig,
  type AskUserQuestion,
  type Message,
  type PermissionDecision,
  type PermissionMode,
  type ToolPermissionContext,
} from "wave-agent-sdk";
import { SocketClient } from "./socketClient.js";
import {
  openDaemonLogForChild,
  readDaemonLogTail,
  type DaemonLogHandle,
} from "./daemonLog.js";
import {
  describeWorktreeSurvival,
  worktreeCreationBranch,
} from "../utils/worktree.js";
import {
  restoreRemoteControl,
  sampleRemoteControlState,
  shouldRestoreRemoteControl,
} from "../remote/remoteControlRestore.js";
import { readStoredRemoteControlName } from "../remote/remoteControlConfig.js";
import {
  describeNotFound,
  isFullSessionId,
  matchByName,
  matchBySessionId,
  normalizeSessionName,
  pickDefaultSessionName,
  renderAmbiguousRef,
  type RefMatch,
  type SessionCandidate,
} from "./sessionRef.js";

/**
 * Fixed default daemon socket (spec: 默认 socket 固定，无 --socket 覆盖). The
 * shape is platform-dependent — a file socket on POSIX, a named pipe on Windows —
 * and both sides derive it from the same function (see ./socketPath.ts).
 */
export { DEFAULT_DAEMON_SOCKET } from "./socketPath.js";

const PERMISSION_MODES: PermissionMode[] = [
  "default",
  "bypassPermissions",
  "acceptEdits",
  "plan",
  "dontAsk",
];

/** How long to wait for an auto-started daemon's socket to come up (mutable so tests can shorten it). */
export const daemonStartTimeout = { ms: 10_000 };
const DAEMON_POLL_INTERVAL_MS = 500;

/**
 * After the launched daemon has already exited nonzero, how much longer to keep
 * trying the socket before giving up. Concurrent clients each launch a daemon and
 * exactly one wins — the loser sees its own child refused ("another daemon is
 * already listening") while the winner may still be coming up, so this window
 * lets it join instead of reporting a failure for a daemon that is fine.
 * (Mutable so tests can shorten it.)
 */
export const daemonExitGrace = { ms: 1_500 };

// ── Connection helpers ─────────────────────────────────────────

function connectDaemon(socketPath: string): Promise<SocketClient> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => resolve(new SocketClient(socket)));
    socket.once("error", (err) => {
      socket.destroy();
      reject(err);
    });
  });
}

/** The launched daemon child plus the log handle its stderr was sent to. */
interface LaunchedDaemon {
  child: ChildProcess;
  log: DaemonLogHandle | undefined;
}

/**
 * Start a wave daemon on demand, detached — the local equivalent of the remote
 * nohup launcher `nohup <wave> --daemon <socket> </dev/null >/dev/null 2>&1 &`
 * (spec: daemon-command.md 按需即用). Re-execs the current wave CLI (`node
 * <this script> --daemon <socket>`) with no stdio and unrefs the child so the
 * client exits without waiting; the daemon cleans stale socket files itself on
 * start.
 *
 * stderr goes to `~/.wave/logs/daemon.log` rather than to a pipe: the daemon is
 * resident and outlives this client, and a write to a closed pipe (EPIPE) could
 * take it down. The file is what makes a failed start diagnosable — the real
 * cause lives in the dead child's stderr.
 */
function startDaemon(socketPath: string): LaunchedDaemon {
  const entry = process.argv[1];
  if (!entry) {
    fail("Cannot start the wave daemon: unknown CLI entry path");
  }
  const log = openDaemonLogForChild();
  const child = spawnHidden(process.execPath, [entry, "--daemon", socketPath], {
    detached: true,
    // The CLI drops ELECTRON_RUN_AS_NODE at startup (utils/argvCompat.ts) so
    // that tools can launch Electron programs; this child is the same bundle
    // re-executed and still needs the flag to run headless instead of opening
    // a second app window. Set it only when we are in fact the Electron
    // runtime: a plain node CLI must not hand its daemon a flag node ignores.
    env: process.versions.electron
      ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
      : process.env,
    // No-op here, kept for intent only: `windowsHide` reaches the child as
    // CREATE_NO_WINDOW, which Windows ignores when DETACHED_PROCESS is also
    // set — and `detached` is exactly that. The daemon's console window (if it
    // ever shows one) cannot be suppressed from here; that needs ConPTY,
    // `Start-Process -WindowStyle Hidden`, or a native CreateProcess call.
    windowsHide: true,
    stdio: ["ignore", "ignore", log ? log.fd : "ignore"],
  });
  if (log) {
    // The child holds its own duplicate of the descriptor.
    try {
      fs.closeSync(log.fd);
    } catch {
      // Already closed — nothing to hand back to the caller either way.
    }
  }
  child.unref();
  return { child, log };
}

/**
 * The client-side failure text for an on-demand start that never became
 * reachable. When the child exited we report *that* (exit code plus the last line
 * it wrote to the log); otherwise the daemon is still alive but slow to come up,
 * and the text keeps the original shape plus the first connect error code.
 */
function describeStartFailure(
  socketPath: string,
  firstErrorCode: string | undefined,
  exitCode: number | null | undefined,
  logTail: string,
): string {
  const reason =
    exitCode === undefined
      ? `started a daemon but it did not come up${
          firstErrorCode ? ` (${firstErrorCode})` : ""
        }`
      : `the daemon process exited with code ${exitCode}`;
  return `Cannot connect to daemon socket ${socketPath}: ${reason}${
    logTail ? ` — ${logTail}` : ""
  }`;
}

/**
 * Connect or start the daemon on demand: try the socket, and when the daemon is
 * not running, launch one detached and retry until its socket accepts a
 * connection (or daemonStartTimeout.ms elapses). A child that exits during the
 * wait fails fast (after a short grace window for the concurrent-start race) and
 * its own stderr is reported. Exits (nonzero) with the spec'd error when the
 * daemon cannot be started/reached.
 */
export async function connectDaemonOrExit(
  socketPath: string,
): Promise<SocketClient> {
  try {
    return await connectDaemon(socketPath);
  } catch (err) {
    const firstErrorCode = (err as NodeJS.ErrnoException).code;
    const { child, log } = startDaemon(socketPath);
    let exitCode: number | null | undefined;
    child.once("exit", (code) => {
      exitCode = code;
    });
    const deadline = Date.now() + daemonStartTimeout.ms;
    while (Date.now() < deadline) {
      await sleep(DAEMON_POLL_INTERVAL_MS);
      try {
        return await connectDaemon(socketPath);
      } catch {
        // Daemon still coming up — keep polling.
      }
      if (exitCode !== undefined) {
        // The process that was supposed to serve this socket is gone. Keep
        // trying for a moment (another client's daemon may be the one coming
        // up), then fail immediately instead of waiting out the full timeout.
        const graceEnd = Date.now() + daemonExitGrace.ms;
        while (Date.now() < graceEnd) {
          try {
            return await connectDaemon(socketPath);
          } catch {
            // Nothing listening yet.
          }
          await sleep(DAEMON_POLL_INTERVAL_MS);
        }
        break;
      }
    }
    console.error(
      describeStartFailure(
        socketPath,
        firstErrorCode,
        exitCode,
        readDaemonLogTail(log),
      ),
    );
    process.exit(1);
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

interface DaemonSessionEntry {
  sessionId: string;
  sessionCwd: string;
  isLoading: boolean;
  /**
   * The other two halves of the idle predicate `wait` / `status` share with
   * `wave -p` (print mode). A session can have ended its foreground turn while a
   * background bash task or subagent is still running, and the last such task
   * flips to `completed` before its completion notification is enqueued for the
   * main agent's follow-up turn — `isLoading` alone reports "done" in both cases.
   *
   * Optional because the daemon is long-lived: upgrading the CLI does not
   * restart it, so this client can talk to an older daemon that does not report
   * them. An absent field reads as `false`, which degrades to the old
   * `isLoading`-only predicate instead of misreading.
   */
  hasRunningBackgroundWork?: boolean;
  hasPendingMessages?: boolean;
  messageCount: number;
  /**
   * The session's title — what `wave daemon` subcommands accept in place of a
   * sessionId (see ./sessionRef.ts). Absent for a session that was never named,
   * and absent from a daemon older than this field (the daemon outlives CLI
   * upgrades), which degrades to id/prefix addressing.
   */
  customTitle?: string;
  /** First real user message — the label when no title is set. */
  firstMessage?: string;
}

/**
 * "This session is idle", with the same three conditions `wave -p` (print mode)
 * waits on: no turn running, no background task / subagent running, and nothing
 * queued. The third one closes the TOCTOU window where the last background task
 * has already flipped to `completed` (so the first two read false) but its
 * completion notification has not been consumed yet and is about to start a
 * follow-up turn. Shared by `wait` and `status` so the two commands cannot
 * disagree about whether a session is idle.
 */
function isIdleSession(entry: DaemonSessionEntry): boolean {
  return (
    !entry.isLoading &&
    entry.hasRunningBackgroundWork !== true &&
    entry.hasPendingMessages !== true
  );
}

interface PendingPermission {
  requestId: string;
  sessionId?: string;
  context: ToolPermissionContext;
}

/**
 * Session-scoped notification filter for the `wave daemon` subcommands.
 *
 * The daemon broadcasts every session-scoped notification to EVERY attached
 * client (`DaemonServer`'s emit loops over all connections) and only annotates
 * the envelope with the owning `sessionId` — demultiplexing is the client's job,
 * which is how the hosts do it (the SDK/JB `NotificationRouter` drops
 * notifications for sessions it has not registered). These subcommands instead
 * applied every push to their own local state, so another session's turn ending
 * (`loadingChange:false`) settled a `wait` that was watching a still-generating
 * session: exit code 0 with a `Status: idle` snapshot, and a foreign
 * `loadingChange:true` satisfied `--from-busy` for a session that never went busy.
 *
 * A notification without a `sessionId` is a global one (e.g. `authUrl`), never
 * another session's state, so it passes.
 *
 * The filter is bound to a session only once `initialize` returns, but the
 * subscription must be installed BEFORE it — the attach replay that carries the
 * settle-time snapshot is emitted from inside `restoreSession`
 * (spec: 订阅早于 initialize/restoreSession 以接收重放). Until `bind` runs
 * nothing matches, which is correct: no session of ours can push yet. See
 * `attachSession`'s `onInitialized` for that hand-off point.
 */
function sessionNotificationFilter(): {
  bind: (sessionId: string) => void;
  accepts: (sessionId: string | undefined) => boolean;
} {
  let attached: string | undefined;
  return {
    bind: (sessionId) => {
      attached = sessionId;
    },
    accepts: (sessionId) => sessionId === undefined || sessionId === attached,
  };
}

/**
 * Whether an attach error means "there is nothing to attach to", in either of
 * the two shapes the SDK uses:
 *
 * - `Session not found`: a well-formed id with no transcript;
 * - `Invalid session ID format`: the reference is not even a UUID — which is
 *   what a *name* (or a typo of one) looks like to the SDK, and it is refused
 *   before any transcript lookup.
 *
 * Both are reported as the miss the caller is prepared for (spec: 会话不存在错误);
 * letting the raw error through would tell a user who typed a name that their
 * "session ID format" is wrong.
 */
function isMissError(err: unknown): boolean {
  const message = (err as Error).message;
  return (
    message.includes("Session not found") ||
    message.includes("Invalid session ID format")
  );
}

/**
 * Attach to a session; returns the initialized sessionId + working directory.
 * Exits (nonzero) with the spec'd error when the session exists neither in the
 * daemon registry nor on disk, destroying the fresh session that `initialize`
 * silently created.
 */
async function attachSession(
  client: SocketClient,
  sessionId: string,
  options: {
    /**
     * Called with the sessionId `initialize` resolved — after `initialize`,
     * before `restoreSession`. That is the only moment a caller's notification
     * filter can learn which session this connection is attached to: the
     * subscription itself is installed earlier, the attach replay arrives later
     * (see `sessionNotificationFilter`).
     */
    onInitialized?: (sessionId: string) => void;
    /**
     * Extra line appended to the not-found error — the reference the user typed
     * was not a sessionId it could attach by, so name resolution already ran
     * and knows what to suggest (see `resolveSessionRef`).
     */
    notFoundHint?: string;
  } = {},
): Promise<{ sessionId: string; currentWorkdir: string }> {
  /** The spec'd miss, with whatever name resolution knows appended. */
  const failMiss = (): never =>
    fail(
      `Session not found or not hosted by this daemon: ${sessionId}${
        options.notFoundHint ? `\n${options.notFoundHint}` : ""
      }`,
    );

  let init: { sessionId: string; currentWorkdir: string };
  try {
    init = (await client.request("initialize", {
      workdir: process.cwd(),
      restoreSessionId: sessionId,
      // A daemon restart leaves the session on disk and re-hosts it here; the
      // re-hosting client is the CLI, and the session file carries no record of
      // its original creator (see the entrypoint story in the telemetry spec).
      entrypoint: "cli",
    })) as { sessionId: string; currentWorkdir: string };
  } catch (err) {
    // A reference that is not even a UUID never gets as far as a transcript
    // lookup: `initialize` itself throws (the SDK validates the id while
    // resolving the restore workdir). Nothing was registered, so there is no
    // junk session to clean up.
    if (isMissError(err)) failMiss();
    throw err;
  }
  const initId = init.sessionId;
  options.onInitialized?.(initId);
  try {
    await client.request("restoreSession", { sessionId }, initId);
  } catch (err) {
    if (isMissError(err)) {
      // initialize silently started a junk fresh session — remove it from the
      // registry so the failed attach leaves no trace (spec: 会话不存在错误).
      await client.request("destroy", undefined, initId).catch(() => {});
      failMiss();
    }
    throw err;
  }
  return init;
}

async function listPendingPermissions(
  client: SocketClient,
): Promise<PendingPermission[]> {
  const result = (await client.request("listPendingPermissions")) as {
    requests: PendingPermission[];
  };
  return result.requests ?? [];
}

/**
 * The daemon's in-memory registry entry for `sessionId`, or undefined when the
 * session is no longer hosted.
 *
 * The registry (not notifications) is the authority on both facts the waiter
 * needs: existence and whether the session is still busy. `destroy` drops
 * the entry, and the only notifications that come with it are side effects of
 * the agent teardown — `loadingChange:false` (destroy aborts, which clears the
 * loading flag) plus a few no-op state re-emits. A `loading:false` push is
 * indistinguishable from "the turn finished", so it can never be read as "the
 * session is gone"; and it happens once, during the destroy, so a waiter that
 * does not act on it is left with no further event and blocks forever.
 *
 * The same reasoning applies to the busy flags themselves: a pushed
 * `loadingChange` can be a transient (an aborted turn re-dispatches a queued one
 * a millisecond later) and — since the daemon broadcasts to every client, see
 * `sessionNotificationFilter` — it can even describe a different session. So
 * `wait` / `status` read the idle predicate (`isIdleSession`, three flags) from
 * here on every wake and treat the pushes as pure wake-up signals.
 */
async function findHostedSession(
  client: SocketClient,
  sessionId: string,
): Promise<DaemonSessionEntry | undefined> {
  return (await listHostedSessions(client)).find(
    (s) => s.sessionId === sessionId,
  );
}

// ── Session references (id / id prefix / name) ─────────────────

/**
 * The daemon's in-memory registry — the authority on which sessions are live,
 * and where the live half of name resolution comes from.
 */
async function listHostedSessions(
  client: SocketClient,
): Promise<DaemonSessionEntry[]> {
  const result = (await client.request("listDaemonSessions")) as {
    sessions: DaemonSessionEntry[];
  };
  return result.sessions ?? [];
}

function liveCandidates(rows: DaemonSessionEntry[]): SessionCandidate[] {
  return rows.map((row) => ({
    sessionId: row.sessionId,
    ...(row.customTitle ? { name: row.customTitle } : {}),
    workdir: row.sessionCwd,
    live: true,
    // Same idle predicate `status` / `wait` / `list` share, so the candidate
    // table cannot disagree with them about a session that ended its turn but
    // still owns running background work.
    status: isIdleSession(row) ? "idle" : "generating",
  }));
}

/**
 * Named sessions from the on-disk index, minus the ones already listed as live
 * (a live session is also on disk; its in-memory title is the authoritative
 * one). This is what keeps a name usable across a daemon restart: the session
 * is re-hosted by the attach that follows, but nothing in memory knows its name
 * until that happens.
 *
 * Only named rows are returned — unnamed ones cannot be addressed by name, and
 * the id prefixes they could offer are deliberately answered by the live
 * registry alone (spec: 前缀匹配作用于 daemon 当前托管或按 id 可寻址的会话).
 */
async function diskNameCandidates(
  client: SocketClient,
  liveIds: Set<string>,
): Promise<SessionCandidate[]> {
  const result = (await client.request("listAllSessions")) as {
    sessions: Array<{
      id: string;
      sessionType?: string;
      workdir: string;
      customTitle?: string;
    }>;
  };
  return (result.sessions ?? [])
    .filter(
      (session) =>
        session.sessionType === "main" &&
        !liveIds.has(session.id) &&
        !!session.customTitle,
    )
    .map((session) => ({
      sessionId: session.id,
      name: session.customTitle,
      workdir: session.workdir,
      live: false,
    }));
}

/**
 * How a subcommand's session argument resolved. `not-found` is deliberately not
 * a hard failure here: `destroy` is idempotent on unknown sessions and the
 * attach-based commands already fail with the spec'd error (and clean up the
 * junk session `initialize` created) — a miss only adds the hint.
 */
type SessionRefResolution =
  | {
      kind: "found";
      sessionId: string;
      workdir: string;
      /** The session's current name, absent when it was never named. */
      name?: string;
      matchedBy: "id" | "id-prefix" | "name";
    }
  | {
      kind: "ambiguous";
      ref: string;
      match: Extract<RefMatch, { kind: "ambiguous" }>;
    }
  | { kind: "not-found"; ref: string; hint: string };

/**
 * Resolve a session *reference* — a complete sessionId, a unique sessionId
 * prefix, or a session's name (its `customTitle`) — to one session.
 *
 * Order (see ./sessionRef.ts): complete id → unique id prefix → exact name.
 * Ids come first so that naming a session `c530` cannot steal the prefix
 * meaning of `c530`, and a miss never guesses: it reports what was tried.
 *
 * The on-disk index is only read when the reference is not a live session — a
 * session that exists on disk but is not hosted right now is re-hosted by the
 * attach that follows (spec: 重托管以会话记录的工作目录为准), so its name has to
 * resolve before that happens.
 */
async function resolveSessionRef(
  client: SocketClient,
  ref: string,
): Promise<SessionRefResolution> {
  const live = liveCandidates(await listHostedSessions(client));
  const byId = matchBySessionId(live, ref);
  if (byId?.kind === "found") {
    const found = live.find((c) => c.sessionId === byId.sessionId);
    return {
      kind: "found",
      sessionId: byId.sessionId,
      workdir: found?.workdir ?? "",
      ...(found?.name ? { name: found.name } : {}),
      matchedBy: byId.matchedBy,
    };
  }
  if (byId?.kind === "ambiguous") {
    return { kind: "ambiguous", ref, match: byId };
  }

  const liveByName = matchByName(live, ref);
  if (liveByName?.kind === "found") {
    const found = live.find((c) => c.sessionId === liveByName.sessionId);
    return {
      kind: "found",
      sessionId: liveByName.sessionId,
      workdir: found?.workdir ?? "",
      ...(found?.name ? { name: found.name } : {}),
      matchedBy: "name",
    };
  }
  if (liveByName?.kind === "ambiguous") {
    return { kind: "ambiguous", ref, match: liveByName };
  }

  const disk = await diskNameCandidates(
    client,
    new Set(live.map((c) => c.sessionId)),
  );
  // A complete id is an id — never reinterpreted as a name (a session titled
  // with a UUID string is not addressable by that title).
  const diskByName = isFullSessionId(ref) ? undefined : matchByName(disk, ref);
  if (diskByName?.kind === "found") {
    const found = disk.find((c) => c.sessionId === diskByName.sessionId);
    return {
      kind: "found",
      sessionId: diskByName.sessionId,
      workdir: found?.workdir ?? "",
      ...(found?.name ? { name: found.name } : {}),
      matchedBy: "name",
    };
  }
  if (diskByName?.kind === "ambiguous") {
    return { kind: "ambiguous", ref, match: diskByName };
  }

  const knownNames = [
    ...live.map((c) => c.name),
    ...disk.map((c) => c.name),
  ].filter((name): name is string => !!name);
  return {
    kind: "not-found",
    ref,
    hint: describeNotFound(ref, [...new Set(knownNames)].sort()),
  };
}

/**
 * The last message of each ambiguous candidate, for the disambiguation table —
 * two sessions can share a name, and what each is currently working on is what
 * tells them apart. Read against the candidate's own sessionId (both are live
 * in the daemon's registry, so no attach is needed) and only for the handful of
 * rows an ambiguity error renders.
 */
async function lastMessagesOf(
  client: SocketClient,
  candidates: SessionCandidate[],
): Promise<Map<string, string>> {
  const messages = new Map<string, string>();
  for (const candidate of candidates) {
    if (!candidate.live) continue;
    try {
      const page = (await client.request(
        "getMessages",
        { limit: 1 },
        candidate.sessionId,
      )) as { messages?: Message[] };
      const text = (page.messages ?? [])
        .map((m) => getMessageContent(m).replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .pop();
      if (text) messages.set(candidate.sessionId, summarize(text));
    } catch {
      // A session that vanished between listing and reading simply has no
      // message to show; the table still separates the others.
    }
  }
  return messages;
}

/** One-line cell for the candidate table: keep the row scannable. */
function summarize(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * The failure text for an ambiguous reference. Never resolves to a "most
 * likely" session: the listed table is the only acceptable answer, because the
 * caller is about to address (or destroy) exactly one session.
 */
async function renderAmbiguousFailure(
  client: SocketClient,
  ref: string,
  match: Extract<RefMatch, { kind: "ambiguous" }>,
): Promise<string> {
  const lastMessages = await lastMessagesOf(client, match.candidates);
  return renderAmbiguousRef(ref, match, (candidate) =>
    lastMessages.get(candidate.sessionId),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** sleep() that can be cancelled, so a lost race never leaves a live timer behind. */
function sleepCancellable(ms: number): {
  promise: Promise<void>;
  cancel: () => void;
} {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

// ── create ─────────────────────────────────────────────────────

export interface CreateOptions {
  /** Working directory for the new session (default: current directory). */
  workdir?: string;
  /** Permission mode for the new session (default: bypassPermissions). */
  permissionMode?: string;
  /** Model override for the new session (default: configured model). */
  model?: string;
  /** Create the session in a new git worktree (name auto-generated when omitted). */
  worktree?: string;
  /** Name to give the session (default: the worktree name, else `<dir>-<n>`). */
  name?: string;
}

/** Names taken on this machine — live sessions plus the on-disk index. */
async function takenSessionNames(client: SocketClient): Promise<string[]> {
  const live = await listHostedSessions(client);
  const names = live
    .map((row) => row.customTitle)
    .filter((name): name is string => !!name);
  const disk = await diskNameCandidates(
    client,
    new Set(live.map((row) => row.sessionId)),
  );
  for (const candidate of disk) {
    if (candidate.name) names.push(candidate.name);
  }
  return names;
}

/**
 * Create a fresh session in the daemon. initialize WITHOUT restoreSessionId
 * always creates a brand-new session (never an attach), so no existence checks
 * are needed. Defaults mirror the daemon's background-task use case: workdir =
 * current directory, permissionMode = bypassPermissions. With --worktree the
 * daemon first creates a git worktree (protocol createWorktree) and the session
 * is created inside it. Prints the new sessionId (first line, for scripts), then
 * its name, plus the worktree path/branch when --worktree was used.
 *
 * Every new session gets a name, because a sessionId is not something a user can
 * dictate or remember (spec: 按名字寻址会话) — `--name` when given, the
 * worktree's name next, and `<workdir basename>-<n>` (n chosen to avoid names
 * already in use) otherwise. The name is the session's `customTitle`, written
 * through the same `renameSession` RPC the desktop app uses, so every host and
 * the session picker show it. A name that is already in use is only warned
 * about (titles are allowed to repeat); resolution then reports the ambiguity.
 */
export async function daemonCreateCommand(
  socketPath: string,
  options: CreateOptions = {},
): Promise<void> {
  const mode = options.permissionMode ?? "bypassPermissions";
  if (!PERMISSION_MODES.includes(mode as PermissionMode)) {
    fail(
      `Invalid permission mode: ${mode} (options: ${PERMISSION_MODES.join(", ")})`,
    );
  }
  // Validated before connecting: a bad name must not start a daemon, exactly
  // like a bad permission mode.
  let requestedName: string | undefined;
  if (options.name !== undefined) {
    const validated = normalizeSessionName(options.name);
    if ("error" in validated) {
      fail(`Invalid --name: ${validated.error}`);
    }
    requestedName = validated.name;
  }
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);
    let workdir = options.workdir ?? process.cwd();
    let worktreePath: string | undefined;
    let worktreeBranch: string | undefined;
    let worktreeName: string | undefined;
    if (options.worktree !== undefined) {
      const wt = (await client.request("createWorktree", {
        workdir,
        name: options.worktree,
      })) as {
        name: string;
        path: string;
        branch: string;
        repoRoot: string;
      };
      workdir = wt.path;
      worktreePath = wt.path;
      worktreeBranch = wt.branch;
      // The name the worktree actually got: the given one, or the one the
      // daemon generated for a bare `--worktree`.
      worktreeName = wt.name;
    }
    const result = (await client.request("initialize", {
      workdir,
      permissionMode: mode,
      model: options.model,
      // The daemon hosts sessions built from several front ends; this one is
      // being created by the CLI (`wave daemon create`).
      entrypoint: "cli",
    })) as { sessionId: string; currentWorkdir?: string };
    const sessionId = result.sessionId;

    const taken = await takenSessionNames(client);
    const name =
      requestedName ??
      worktreeName ??
      pickDefaultSessionName(
        path.basename(result.currentWorkdir ?? workdir),
        taken,
      );
    if (taken.includes(name)) {
      // Not a failure: two sessions may share a title (the desktop app allows
      // it). It does mean the name alone can no longer address this one.
      console.error(
        `Warning: another session is already named "${name}"; addressing it by that name will report an ambiguity (use the sessionId, or \`wave daemon rename\` one of them)`,
      );
    }
    await client.request("renameSession", {
      sessionId,
      workdir: result.currentWorkdir ?? workdir,
      title: name,
    });

    console.log(sessionId);
    console.log(`Name: ${name}`);
    if (worktreePath !== undefined) {
      console.log(`Worktree: ${worktreePath} (branch: ${worktreeBranch})`);
    }
  } catch (err) {
    fail(`wave daemon create failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(0);
}

// ── list ───────────────────────────────────────────────────────

export async function daemonListCommand(socketPath: string): Promise<void> {
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);
    const result = (await client.request("listDaemonSessions")) as {
      sessions: DaemonSessionEntry[];
    };
    const sessions = result.sessions ?? [];

    if (sessions.length > 0) {
      const rows = sessions.map((s) => ({
        sessionId: s.sessionId,
        // The name subcommands accept in place of a sessionId (`-` = never
        // named: such a session is addressable by id / id prefix only).
        name: s.customTitle ?? "-",
        // Same idle predicate as `status` / `wait` (`isIdleSession`), so the
        // three cannot disagree about a session that ended its turn but still
        // owns running background work.
        status: isIdleSession(s) ? "idle" : "generating",
        messageCount: String(s.messageCount),
        sessionCwd: s.sessionCwd,
      }));
      const width = (key: keyof (typeof rows)[number]) =>
        Math.max(...rows.map((r) => r[key].length), key.length);
      const pad = (value: string, w: number) => value.padEnd(w);

      console.log(
        `${pad("Session", width("sessionId"))}  ${pad("Name", width("name"))}  ${pad("Status", width("status"))}  ${pad("Messages", width("messageCount"))}  Working directory`,
      );
      for (const r of rows) {
        console.log(
          `${pad(r.sessionId, width("sessionId"))}  ${pad(r.name, width("name"))}  ${pad(r.status, width("status"))}  ${pad(r.messageCount, width("messageCount"))}  ${r.sessionCwd}`,
        );
      }
    } else {
      // Daemon idle-exit is normal — an empty registry is not an error.
      console.log("No sessions");
    }
  } catch (err) {
    fail(`wave daemon list failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  // Exits outside the try so the success path's exit is never re-wrapped by the
  // error handler above.
  process.exit(0);
}

// ── status ─────────────────────────────────────────────────────

function summarizeToolInput(context: ToolPermissionContext): string {
  const input = context.toolInput;
  if (!input || Object.keys(input).length === 0) return "";
  let text: string;
  try {
    text = JSON.stringify(input);
  } catch {
    text = "";
  }
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** The questions array of an AskUserQuestion toolInput (SDK schema), if any. */
function getAskUserQuestions(
  context: ToolPermissionContext,
): AskUserQuestion[] | undefined {
  const raw = context.toolInput?.questions;
  return Array.isArray(raw) && raw.length > 0
    ? (raw as AskUserQuestion[])
    : undefined;
}

/**
 * Multi-line full render of an AskUserQuestion tool input, mirroring the
 * desktop ConfirmationDialog layout so the CLI user sees every question and
 * option (spec: daemon-command.md AskUserQuestion 多行完整渲染). Question
 * lines carry the 1-based question number + header; option lines carry the
 * 0-based number that `respond --answer` accepts.
 */
function renderAskUserQuestions(context: ToolPermissionContext): string {
  const questions = getAskUserQuestions(context);
  if (!questions) return "";
  return questions
    .map((q, qi) => {
      const title = `    Q${qi + 1} [${q.header}] ${q.question}`;
      const options = (q.options ?? []).map(
        (o, oi) =>
          `      ${oi}. ${o.label}${o.description ? ` — ${o.description}` : ""}`,
      );
      return [title, ...options].join("\n");
    })
    .join("\n");
}

/**
 * Parse `respond --answer` for an AskUserQuestion request. Legacy format — a
 * valid JSON object keyed by the full question text (value = the option label,
 * exactly what the desktop dialog would submit) — passes through untouched.
 * Anything else is parsed as comma-separated option numbers: the i-th number
 * answers the i-th question (as numbered Q1..Qn by `wave daemon status`),
 * 0-based like the status rendering, and is mapped to that option's label so
 * the model sees the same answers the GUI would produce.
 */
function parseAskUserQuestionAnswer(
  raw: string,
  context: ToolPermissionContext,
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON — fall through to per-question option numbers below.
  }
  const questions = getAskUserQuestions(context);
  if (!questions) {
    fail(
      `Cannot parse --answer "${raw}": not a JSON object of {question: answer} and the pending request has no questions to answer by number`,
    );
  }
  const numbers = raw.split(",").map((n) => n.trim());
  if (numbers.length !== questions.length) {
    fail(
      `--answer must give one option number per question (${questions.length} question${questions.length > 1 ? "s" : ""}, comma-separated, matching the numbering in \`wave daemon status\`): got ${numbers.length} number${numbers.length > 1 ? "s" : ""} in "${raw}"`,
    );
  }
  const answers: Record<string, unknown> = {};
  numbers.forEach((n, qi) => {
    const q = questions[qi];
    if (!/^\d+$/.test(n)) {
      fail(
        `--answer contains a non-numeric option number "${n}" for question ${qi + 1} (${q.question})`,
      );
    }
    const options = q.options ?? [];
    const idx = Number(n);
    if (idx >= options.length) {
      fail(
        `Option number ${n} is out of range for question ${qi + 1} (${q.question}): options are numbered 0..${options.length - 1}`,
      );
    }
    const label = options[idx].label;
    answers[q.question] = q.multiSelect ? [label] : label;
  });
  return answers;
}

interface SessionSnapshot {
  sessionId: string;
  currentWorkdir: string;
  /** `idle` / `generating` / `waiting for approval`. */
  status: string;
  pending: PendingPermission[];
  messages: Message[];
  /** Trailing messages to render; 0 renders no message text at all. */
  lines: number;
}

/**
 * Render the session snapshot shared by `status` and `wait` (they must be
 * byte-compatible so `msg=$(wave daemon wait <id>)` yields exactly what
 * `wave daemon status <id>` prints): the header, the `Status:` line, the pending
 * approval list (AskUserQuestion rendered in full, see renderAskUserQuestions)
 * and the last `lines` messages. `lines <= 0` renders no message text at all —
 * the status-line-only shape for monitors. Guards against 0 because
 * `Array.prototype.slice(-0)` means `slice(0)`, i.e. the WHOLE history.
 */
function renderSessionSnapshot(snapshot: SessionSnapshot): void {
  console.log(`Session: ${snapshot.sessionId}`);
  console.log(`Working directory: ${snapshot.currentWorkdir}`);
  console.log(`Status: ${snapshot.status}`);

  if (snapshot.pending.length > 0) {
    console.log("");
    console.log("Pending approval requests:");
    for (const r of snapshot.pending) {
      if (r.context.toolName === ASK_USER_QUESTION_TOOL_NAME) {
        const questions = renderAskUserQuestions(r.context);
        if (questions) {
          console.log(`  ${r.requestId}  ${r.context.toolName}`);
          console.log(questions);
          continue;
        }
      }
      const params = summarizeToolInput(r.context);
      console.log(
        `  ${r.requestId}  ${r.context.toolName}${params ? `  ${params}` : ""}`,
      );
    }
  }

  const recent =
    snapshot.lines > 0 ? snapshot.messages.slice(-snapshot.lines) : [];
  if (recent.length > 0) {
    console.log("");
    console.log(`Recent messages (${recent.length}):`);
    for (const m of recent) {
      const text = getMessageContent(m).replace(/\s+/g, " ").trim();
      if (!text) continue; // tool-only messages carry no readable text
      console.log(`  [${m.role}] ${text}`);
    }
  }
}

/**
 * `wave daemon status <sessionId> [--lines N]`.
 *
 * `lines` is the number of trailing messages to render (default 1 — the last
 * message alone, so the default output stays bounded even when one message is a
 * multi-thousand-character report). `lines <= 0` renders no message text at all
 * (just the session header + `Status:` line) — the polling shape for monitors
 * that only watch the status. A one-shot snapshot that always returns
 * immediately; blocking on a state change is `daemonWaitCommand`.
 *
 * `Status:` uses the same idle predicate `wait` blocks on (`isIdleSession`):
 * `generating` covers "the turn is running" AND "the turn ended but background
 * work is still running", so `status` never says `idle` for a session a `wait`
 * would keep blocking on.
 */
export async function daemonStatusCommand(
  socketPath: string,
  sessionRef: string,
  lines = 1,
): Promise<void> {
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);

    // Accept a name (or a unique id prefix) wherever a sessionId is documented:
    // same for every subcommand, resolved in one place (see resolveSessionRef).
    const resolved = await resolveSessionRef(client, sessionRef);
    if (resolved.kind === "ambiguous") {
      fail(await renderAmbiguousFailure(client, sessionRef, resolved.match));
    }
    const sessionId =
      resolved.kind === "found" ? resolved.sessionId : sessionRef;

    // Subscribe BEFORE initialize/restoreSession so the replayed loadingChange
    // snapshot is captured (spec: 依据重放的 loadingChange 快照显示状态); drop
    // other sessions' pushes so the snapshot reports THIS session (a foreign
    // turn's loadingChange used to flip this flag).
    let loading = false;
    const filter = sessionNotificationFilter();
    client.onNotification("loadingChange", (params, sessionId) => {
      if (!filter.accepts(sessionId)) return;
      loading = (params as { loading: boolean }).loading;
    });

    const init = await attachSession(client, sessionId, {
      onInitialized: filter.bind,
      ...(resolved.kind === "not-found" ? { notFoundHint: resolved.hint } : {}),
    });
    const initId = init.sessionId;

    // listPendingPermissions is the authoritative "waiting for approval" signal
    // (spec: 单凭消息无法区分等审批与执行中，须结合 listPendingPermissions).
    const pending = (await listPendingPermissions(client)).filter(
      (r) => r.sessionId === initId || r.sessionId === sessionId,
    );
    // The idle decision uses the SAME predicate `wait` blocks on (`isIdleSession`,
    // three flags) so the two commands cannot disagree: a session whose turn ended
    // while background work keeps running (or with a completion notification still
    // queued) is not idle, and reporting idle here would contradict a `wait` still
    // blocked on it. The registry answers authoritatively; the replayed
    // `loadingChange` snapshot above is the fallback for a session that vanished
    // between the attach and this read.
    const hosted = await findHostedSession(client, initId);
    const messages = (await client.request(
      "getMessages",
      undefined,
      initId,
    )) as {
      messages: Message[];
    };

    const busy = hosted ? !isIdleSession(hosted) : loading;
    const status =
      pending.length > 0
        ? "waiting for approval"
        : busy
          ? "generating"
          : "idle";
    renderSessionSnapshot({
      sessionId: initId,
      currentWorkdir: init.currentWorkdir,
      status,
      pending,
      messages: messages.messages,
      lines,
    });
  } catch (err) {
    fail(`wave daemon status failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(0);
}

// ── wait ───────────────────────────────────────────────────────

export interface WaitOptions {
  /** Recent messages to render on exit (default 1; 0 = status line only). */
  lines?: number;
  /** Require at least one observed busy phase before accepting idle. */
  fromBusy?: boolean;
  /** Seconds to wait before giving up; undefined waits forever. */
  timeout?: number;
}

/**
 * How often the wait re-asks the daemon registry (`listDaemonSessions`) and the
 * pending-approval list (`listPendingPermissions`) — the facts that cannot be
 * trusted to a push. Approvals push nothing at all (spec: 单凭消息无法区分等审批与执行中);
 * a destroyed session pushes only `loadingChange:false`, which is what a
 * finished turn looks like; and the loading flag itself is re-read from the
 * registry rather than taken from the push. This is "go ask the daemon about
 * the facts", not the "poll the status every N seconds" pattern the push-driven
 * wait exists to replace (spec: `wait` 的退出码是契约): a wake-up still comes
 * from our own session's `loadingChange`, and this tick is only the backstop for
 * pushes that never arrive. A local socket round-trip is cheap but busy-polling
 * it is still wrong — never faster than 1s. Mutable so tests can shorten it.
 */
export const waitPollInterval = { ms: 2_000 };

/**
 * `wave daemon wait <sessionId> [--lines N] [--from-busy] [--timeout <秒>]`.
 *
 * Block until the session settles, print the final snapshot — byte-compatible
 * with `wave daemon status <sessionId> --lines N`, so
 * `msg=$(wave daemon wait <id>)` captures the report itself — and exit:
 * `0` = idle, `3` = waiting for permission approval (returned immediately,
 * never waited out), `1` = error (unreachable daemon / unknown session /
 * `--timeout` elapsed). stdout carries the snapshot only; progress goes to
 * stderr.
 *
 * Idle is decided from the daemon registry, woken by pushes. The
 * `loadingChange` / `backgroundTasksChange` subscriptions (installed BEFORE
 * initialize/restoreSession, so the attach replay is not missed) are filtered to
 * THIS session and used purely as wake-ups: the loop then re-reads the
 * authoritative idle predicate (`isIdleSession`) from the registry it already
 * queries for the existence check — the daemon is never polled for status on a
 * timer. Reading the flags from the registry rather than from a notification
 * matters because a pushed `loadingChange` can be a transient (an aborted turn
 * re-dispatches a queued one a millisecond later) and, since the daemon
 * broadcasts to every client, it can even describe another session
 * (`sessionNotificationFilter`).
 *
 * "Idle" is the same three conditions `wave -p` (print mode) waits on — no turn
 * running, no background task / subagent running, nothing queued — because
 * `isLoading` alone reports "done" for a session whose foreground turn ended
 * while the background work it launched is still going (the turn-end clears the
 * flag; the background task's completion notification only arrives later and
 * starts a follow-up turn). `backgroundTasksChange` is therefore a wake source
 * of its own: without it, "the background task started/finished" would only be
 * noticed on the 2s backstop tick.
 *
 * Decision order is existence → pending (3) → idle (0) → timeout (1).
 * Existence comes first because a destroyed session's only announcement is
 * `loadingChange:false` (destroy aborts the turn), which is indistinguishable
 * from a finish: read as idle it reports a false "done" for a session that is
 * gone, and a waiter that does not act on it gets no further event at all and
 * hangs (which is what happened before this check existed).
 *
 * A session that gets RE-KEYED while we block on it is followed, not mourned:
 * `clearMessages` / `initializeFromSession` / a recovery-recreating
 * `updateConfig` move the daemon registry entry to a new sessionId and announce
 * it with `sessionIdChange` (envelope = the id we know, payload = the new one),
 * so the waiter rebinds its filter and its id and keeps watching the same
 * session — a re-key is not a destroy (spec: 换键不等于销毁).
 */
export async function daemonWaitCommand(
  socketPath: string,
  sessionRef: string,
  options: WaitOptions = {},
): Promise<void> {
  const lines = options.lines ?? 1;
  const fromBusy = options.fromBusy ?? false;
  const timeoutMs =
    options.timeout !== undefined ? options.timeout * 1000 : undefined;

  let client: SocketClient | undefined;
  let exitCode = 0;
  try {
    const socket = await connectDaemonOrExit(socketPath);
    client = socket;

    // Name / id-prefix addressing, resolved once up front — everything below
    // (attach, registry reads, re-key following) works on the sessionId.
    const resolved = await resolveSessionRef(socket, sessionRef);
    if (resolved.kind === "ambiguous") {
      fail(await renderAmbiguousFailure(socket, sessionRef, resolved.match));
    }
    const sessionId =
      resolved.kind === "found" ? resolved.sessionId : sessionRef;

    let sawBusy = false;
    // Push-driven wake: the deferred is re-armed on every bump and the loop
    // re-reads the registry after every await, so no state change can be
    // missed. Foreign sessions are filtered out so a crowded daemon cannot turn
    // their pushes into wake-ups (spec: 只认本会话的推送).
    let resolveWake: (() => void) | undefined;
    let wakePromise = new Promise<void>((resolve) => {
      resolveWake = resolve;
    });
    const bump = () => {
      const resolve = resolveWake;
      wakePromise = new Promise<void>((r) => {
        resolveWake = r;
      });
      resolve?.();
    };
    const filter = sessionNotificationFilter();
    socket.onNotification("loadingChange", (params, sid) => {
      if (!filter.accepts(sid)) return;
      // The payload is only a hint that OUR session changed: `--from-busy`
      // accepts it as one way to observe the busy phase, while the idle
      // decision below comes from the registry.
      if ((params as { loading: boolean }).loading) sawBusy = true;
      bump();
    });
    // Background tasks starting or finishing change the idle predicate without
    // touching `isLoading` (a foreground turn can end while its background bash
    // task / subagent keeps running), so this push is a wake source too —
    // otherwise "it finished" would only be seen on the low-frequency backstop
    // tick. Payload is ignored: the registry is re-read, exactly as above.
    socket.onNotification("backgroundTasksChange", (_params, sid) => {
      if (!filter.accepts(sid)) return;
      bump();
    });

    // A session can be RE-KEYED while we block on it — `clearMessages` (which
    // mints a fresh id) or `initializeFromSession` with another id moves the
    // daemon registry entry to a new sessionId; `updateConfig` does the same when
    // its recreate cannot restore the transcript. The re-key is announced (this
    // notification, envelope = the id we know, payload = the new one) and the
    // registry key moves in the same tick, so a waiter that keeps using the old id
    // both misses it in `listDaemonSessions` (⇒ false "no longer exists", exit 1,
    // for a session that is alive) and stops receiving its pushes. Follow the
    // rename instead: same session, new id — nothing about it was destroyed.
    // `watch.id` is the id this waiter tracks: empty until the attach below binds
    // it, then the live id, re-pointed by every rename we see.
    const watch = { id: "" };
    socket.onNotification("sessionIdChange", (params, sid) => {
      const next = (params as { sessionId?: string }).sessionId;
      // Envelope-less renames are fired while an agent is being CREATED (its
      // context has no id yet): they belong to the attach handshake below, whose
      // reply carries the final id, so there is nothing to follow here. A rename
      // seen before we know our id would mean the daemon re-keyed the session mid
      // handshake — the attach itself gives up on that (its `restoreSession` still
      // carries the pre-rename id), which is a separate, pre-existing gap.
      if (sid === undefined || !next || !watch.id) return;
      if (!filter.accepts(sid)) return; // another session's rename
      watch.id = next;
      filter.bind(next);
      bump();
    });

    const init = await attachSession(socket, sessionId, {
      onInitialized: (id) => {
        watch.id = id;
        filter.bind(id);
      },
      ...(resolved.kind === "not-found" ? { notFoundHint: resolved.hint } : {}),
    });

    // Read against the tracked session, retrying when a re-key lands while the
    // read is in flight. The daemon announces the rename and moves the registry
    // entry in one tick, but a request sent moments earlier under the OLD id is
    // answered only afterwards — and its answer then describes an id that no
    // longer exists: a miss for a session that is very much alive ("no longer
    // exists" / exit 1) or a "Session not found" from the settle read. An answer
    // that a re-key invalidated is not evidence, so ask again on the new id. The
    // loop only repeats when a rename notification actually arrived, so it cannot
    // spin without the daemon re-keying the session over and over.
    const read = async <T>(fn: (id: string) => Promise<T>): Promise<T> => {
      for (;;) {
        const id = watch.id;
        try {
          const result = await fn(id);
          if (watch.id !== id) continue;
          return result;
        } catch (err) {
          if (watch.id !== id) continue;
          throw err;
        }
      }
    };

    // listPendingPermissions is the authoritative "waiting for approval" signal
    // (spec: 单凭消息无法区分等审批与执行中，须结合 listPendingPermissions).
    const pendingForSession = (): Promise<PendingPermission[]> =>
      read(async (id) => {
        const all = await listPendingPermissions(socket);
        return all.filter(
          (r) =>
            r.sessionId === id ||
            r.sessionId === init.sessionId ||
            r.sessionId === sessionId,
        );
      });

    const settle = async (status: string, pending: PendingPermission[]) => {
      const result = (await read(
        (id) =>
          socket.request("getMessages", undefined, id) as Promise<{
            messages: Message[];
          }>,
      )) as {
        messages: Message[];
      };
      renderSessionSnapshot({
        sessionId: watch.id,
        currentWorkdir: init.currentWorkdir,
        status,
        pending,
        messages: result.messages ?? [],
        lines,
      });
    };

    // The second way `--from-busy` learns that the busy phase HAPPENED: a turn
    // that both started and ended before this client attached leaves nothing to
    // observe — the replayed snapshot is idle, no `loadingChange:true` arrives,
    // and every registry read says idle — so `sawBusy` can never become true.
    // `wave daemon send <id> …; sleep 8; wave daemon wait <id> --from-busy`, the
    // ordinary way to fetch a delegated report, hung until `--timeout` (default:
    // never) because of exactly that (issue #2744). The finished turn is still
    // visible in the session's own transcript, so ask it: a dispatched turn that
    // produced anything (reply, tool call, or the notice a failed turn ends
    // with — all of them live in an assistant message) leaves that assistant
    // message last, while an unstarted dispatch leaves the user message last.
    //
    // The transcript, not a counter in the registry, because: re-hosting a
    // session (`initialize` + `restoreSession` on attach, after a daemon
    // restart) rebuilds the agent from disk, so anything the daemon counts in
    // memory restarts at zero while the transcript still answers the question;
    // and the daemon is long-lived, so a new CLI has to work against one started
    // by an older version — a transcript read needs no new field on the wire.
    // Memoized on the registry's `messageCount` (thread-wide, so it moves
    // whenever a message is appended) because the loop asks again on every idle
    // read while it holds: copying a long conversation every 2s buys nothing.
    let finishedTurn:
      | { sessionId: string; messageCount: number; value: boolean }
      | undefined;
    const turnAlreadyFinished = async (
      entry: DaemonSessionEntry,
    ): Promise<boolean> => {
      const known = finishedTurn;
      if (
        known &&
        known.sessionId === watch.id &&
        known.messageCount === entry.messageCount
      ) {
        return known.value;
      }
      const result = (await read(
        (id) =>
          socket.request("getMessages", undefined, id) as Promise<{
            messages: Message[];
          }>,
      )) as { messages?: Message[] };
      const newest = (result.messages ?? []).at(-1);
      const value = newest?.role === "assistant";
      finishedTurn = {
        sessionId: watch.id,
        messageCount: entry.messageCount,
        value,
      };
      return value;
    };

    const deadline =
      timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
    let announced = false;
    while (true) {
      // Session existence FIRST (spec: 阻塞等待会话空闲 场景 10). A session
      // destroyed by another client — `wave daemon destroy <id>` while this
      // daemon keeps running — announces itself only as `loadingChange:false`
      // (destroy aborts the turn, which clears the loading flag) plus a few
      // no-op state re-emits. That is not a usable signal: `loading:false` is
      // exactly what "the turn finished" looks like, so a waiter that does not
      // act on the wake is left with no further event and blocks forever —
      // which is what happened before this check existed. Ask the registry
      // instead: this query also carries the authoritative idle predicate
      // (`isIdleSession`) the decision below uses. It rides the same
      // low-frequency fallback tick as the approval check — that tick is the
      // backstop, while the ordinary wake-ups are our own session's
      // `loadingChange` / `backgroundTasksChange`. The order matters: the
      // destroy's `loadingChange:false` describes a session whose registry entry
      // is about to disappear, so deciding idle first could report a settled
      // session that no longer exists — a false success is worse than hanging.
      // A miss is never an unfollowed rename: the daemon writes
      // `sessionIdChange` and moves the registry entry in the same tick, and a
      // read answered under an id a rename superseded is retried rather than
      // trusted (`read` above). What is left is a session that really is gone.
      const hosted = await read((id) => findHostedSession(socket, id));
      if (!hosted) {
        fail(
          `wave daemon wait failed: Session ${sessionId} no longer exists (destroyed while waiting)`,
        );
      }
      const idle = isIdleSession(hosted);
      // A busy reading from the registry is an observed busy phase too:
      // `--from-busy` must not depend on having caught a `loadingChange:true`
      // push (a turn that started before this waiter attached pushes none, and
      // the replay is only as fresh as the moment of the attach). "Busy" is the
      // complement of the idle predicate, so a session that is only running
      // background work (or has a completion notification still queued) counts as
      // observed busy — otherwise `--from-busy` would wait for a busy phase that
      // has already happened and never accept the idle that follows.
      if (!idle) sawBusy = true;
      // Approvals beat idle, and the check runs BEFORE the idle decision — a
      // session frozen on an approval keeps `loading: true` (so it would never
      // settle) and one that just turned `loading: false` must not be mistaken
      // for finished before the pending list is consulted.
      const pending = await pendingForSession();
      if (pending.length > 0) {
        await settle("waiting for approval", pending);
        exitCode = 3;
        break;
      }
      // Idle comes from the registry, never from a single push: already idle at
      // call time settles immediately — never hanging beats winning the race.
      // --from-busy holds out for evidence that the busy phase happened first:
      // either it was observed (see `sawBusy`), or the turn it was waiting on
      // has already finished and left its reply in the transcript (see
      // `turnAlreadyFinished` — the `send` → `sleep` → `wait` shape). Without
      // that second signal, a turn that started and ended before the attach
      // reads as "busy never happened" and the waiter rejects the idle in front
      // of it forever.
      if (
        idle &&
        (!fromBusy || sawBusy || (await turnAlreadyFinished(hosted)))
      ) {
        await settle("idle", []);
        break;
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        fail(
          `Timed out waiting for session ${sessionId} to become idle (waited ${options.timeout}s); it is still busy (generating, or running background work)`,
        );
      }
      if (!announced) {
        announced = true;
        console.error(`Waiting for session ${watch.id} to become idle…`);
      }
      const tick = sleepCancellable(waitPollInterval.ms);
      const timer =
        deadline !== undefined
          ? sleepCancellable(Math.max(0, deadline - Date.now()))
          : undefined;
      await Promise.race([
        wakePromise,
        tick.promise,
        ...(timer ? [timer.promise] : []),
      ]);
      tick.cancel();
      timer?.cancel();
    }
  } catch (err) {
    fail(`wave daemon wait failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(exitCode);
}

// ── send ───────────────────────────────────────────────────────

export interface SendOptions {
  /** Seconds to wait for the reply; 0 (default) = async dispatch: inject the
   * message and exit immediately without waiting (fire-and-forget). */
  wait: number;
  /**
   * `--now`: interrupt the turn that is running right now (its unfinished
   * output is discarded) and dispatch this message instead of queueing it
   * behind that turn. Queued messages that are not this one are kept and go
   * out afterwards (the daemon's `sendMessage {force}` path — the same one the
   * desktop app's "send now" uses).
   */
  now?: boolean;
}

/**
 * Inject a message into a session and, when `--wait <N>` is given, wait for the
 * reply that corresponds to it and print the pure final reply text.
 *
 * Default (no --wait) is async dispatch: the command exits 0 as soon as the
 * message is delivered (the message lands in history on an idle session, or is
 * enqueued when the session is busy) — the sender never blocks on the reply,
 * progress is tracked via `status` (spec: send 默认异步派单).
 *
 * `--now` changes *where the message lands*, not how the command waits: the
 * running turn is interrupted (its unfinished output is discarded), the rest of
 * the queue is kept, and this message starts immediately. That is the daemon's
 * `force` path — the same one the desktop app's "send now" uses — rather than
 * "abort, then send" from the shell, which would let the abort resume the queue
 * and push this message to the tail (spec: send --now).
 *
 * Completion detection (wait mode): `sendMessage` on an idle session resolves
 * only after the whole turn finishes (InteractionService awaits
 * sendAIMessage), while on a busy session it enqueues and returns immediately —
 * so stopping on a bare `loadingChange:false` would exit early on the PREVIOUS
 * turn's completion when queued behind a busy session. Instead, track the
 * message IDs: `ourUserMessage` is the user message added when OUR turn starts
 * (userMessageAdded), and the reply is the last assistantMessageAdded observed
 * after it. A stale loading:false can then never satisfy the wait condition
 * early (the reply has not been added yet).
 *
 * The tracked session id follows a re-key (`sessionIdChange`) for the same reason
 * `wait` does: the reply arrives on the NEW id, so a waiter still bound to the old
 * one would drop the pushes that complete it and report a false timeout, and its
 * `getMessages` would come back "Session not found".
 */
export async function daemonSendCommand(
  socketPath: string,
  sessionRef: string,
  message: string,
  options: SendOptions = { wait: 0 },
): Promise<void> {
  // connectDaemonOrExit exits on failure — no client to dispose in that case.
  const client = await connectDaemonOrExit(socketPath);

  // Name / id-prefix addressing (see resolveSessionRef); everything below —
  // attach, `Sent message to session:` — reports the resolved sessionId.
  const resolved = await resolveSessionRef(client, sessionRef);
  if (resolved.kind === "ambiguous") {
    const message = await renderAmbiguousFailure(
      client,
      sessionRef,
      resolved.match,
    );
    client.dispose();
    fail(message);
  }
  const sessionId = resolved.kind === "found" ? resolved.sessionId : sessionRef;

  let loading = false;
  let sent = false;
  let ourUserMessageId: string | undefined;
  let replyMessageId: string | undefined;
  // Only THIS session's pushes may move the state below: the daemon broadcasts
  // every session's notifications to every client, so an unfiltered
  // `userMessageAdded` / `assistantMessageAdded` / `loadingChange` from a
  // concurrent session could report "sent" before our message landed and pair
  // the reply tracking with another conversation's messages
  // (see sessionNotificationFilter).
  const filter = sessionNotificationFilter();
  // `watch.id` is the session this send is attached to — empty until the attach
  // binds it, then the live id, re-pointed when the daemon re-keys the session
  // (see the matching handler in daemonWaitCommand): completion is detected from
  // THIS session's pushes, so a waiter left on the pre-rename id would drop them
  // and report a false `--wait` timeout for a turn that is still running.
  const watch = { id: "" };
  client.onNotification("sessionIdChange", (params, sessionId) => {
    const next = (params as { sessionId?: string }).sessionId;
    if (sessionId === undefined || !next || !watch.id) return;
    if (!filter.accepts(sessionId)) return;
    watch.id = next;
    filter.bind(next);
  });
  client.onNotification("userMessageAdded", (params, sessionId) => {
    if (!filter.accepts(sessionId)) return;
    if (!sent) return; // ignore messages added during attach
    ourUserMessageId = (params as { message: Message }).message.id;
  });
  client.onNotification("assistantMessageAdded", (params, sessionId) => {
    if (!filter.accepts(sessionId)) return;
    if (!sent || ourUserMessageId === undefined) return; // not our turn yet
    replyMessageId = (params as { message: Message }).message.id;
  });
  client.onNotification("loadingChange", (params, sessionId) => {
    if (!filter.accepts(sessionId)) return;
    loading = (params as { loading: boolean }).loading;
  });

  try {
    await attachSession(client, sessionId, {
      onInitialized: (id) => {
        watch.id = id;
        filter.bind(id);
      },
      ...(resolved.kind === "not-found" ? { notFoundHint: resolved.hint } : {}),
    });
    sent = true;
  } catch (err) {
    client.dispose();
    fail(`wave daemon send failed: ${(err as Error).message}`);
  }

  // `--now` is the only thing that ever sets `force`: the daemon's `force`
  // handler already does the whole "interrupt the running turn (without
  // resuming the queue), then send this message" sequence in one go
  // (agentBridge `sendMessage` — the path the desktop app's "send now" uses),
  // so the CLI has nothing to re-implement. Without the flag the key is absent,
  // so the default path stays byte-identical to before — a default send must
  // never quietly start interrupting turns.
  const sendParams = options.now
    ? { text: message, force: true }
    : { text: message };

  if (options.wait <= 0) {
    // Async dispatch mode (default, --wait 0): exit as soon as the message is
    // DELIVERED, not when the turn completes. The sendMessage RPC resolves only
    // after the whole turn on an idle session (InteractionService awaits
    // sendAIMessage) but returns right after enqueueing on a busy session — so
    // delivery is the earlier of our userMessageAdded notification (idle: the
    // message lands in history before the turn starts) and the RPC response
    // itself (busy: enqueued immediately). The daemon keeps running the turn
    // after this client disconnects (attach 语义) — progress is tracked via
    // `status` (spec: send 默认异步派单).
    const sendPromise = client.request("sendMessage", sendParams, watch.id);
    const userMessage = new Promise<"userMessageAdded">((resolve) => {
      client.onNotification("userMessageAdded", (params, sessionId) => {
        if (!filter.accepts(sessionId)) return;
        if (ourUserMessageId !== undefined) resolve("userMessageAdded");
      });
    });
    try {
      await Promise.race([sendPromise, userMessage]);
    } catch (err) {
      client.dispose();
      fail(`wave daemon send failed: ${(err as Error).message}`);
    }
    client.dispose();
    console.log(`Sent message to session: ${sessionId}`);
    process.exit(0);
  }

  try {
    await client.request("sendMessage", sendParams, watch.id);
  } catch (err) {
    client.dispose();
    fail(`wave daemon send failed: ${(err as Error).message}`);
  }

  // Wait for the reply that corresponds to our message (--wait N mode). N is
  // the seconds bound of the wait; the loop never hangs indefinitely (spec:
  // --wait 兜底避免无限挂起).
  const started = Date.now();
  const timeoutMs = options.wait * 1000;
  while (!(loading === false && replyMessageId !== undefined)) {
    if (Date.now() - started > timeoutMs) {
      // Timeout backstop: the most likely cause is a session waiting on a
      // permission approval — point the user at respond (spec: 不无限期挂起).
      const pending = (await listPendingPermissions(client)).filter(
        (r) => r.sessionId === sessionId || r.sessionId === watch.id,
      );
      client.dispose();
      if (pending.length > 0) {
        fail(
          `Session is waiting for permission approval; handle it with \`wave daemon respond ${sessionId} ${pending[0].requestId}\` and retry`,
        );
      }
      fail(
        `Timed out waiting for a reply (${options.wait}s), no assistant reply received`,
      );
    }
    await sleep(200);
  }

  try {
    const result = (await client.request(
      "getMessages",
      undefined,
      watch.id,
    )) as {
      messages: Message[];
    };
    const reply = result.messages.find((m) => m.id === replyMessageId);
    // Pure final-reply text only; streaming deltas / subagent internals never
    // reach stdout (spec: send 输出纯净性).
    if (reply) {
      const content = getMessageContent(reply).replace(/\s+/g, " ").trim();
      if (content) {
        console.log(content);
      } else if (reply.blocks.some((b) => b.type === "reasoning")) {
        // Interrupted mid-generation (e.g. `wave daemon abort`): the reply was
        // finalized with reasoning but no text. Surface the interruption
        // instead of silently exiting 0 with no output (spec: 中断需明确提示).
        fail("Message aborted before producing a reply");
      }
    } else {
      fail("No reply received for the message");
    }
  } catch (err) {
    fail(`wave daemon send failed: ${(err as Error).message}`);
  } finally {
    client.dispose();
  }
  process.exit(0);
}

// ── respond ────────────────────────────────────────────────────

export interface RespondOptions {
  allow?: boolean;
  deny?: boolean;
  reason?: string;
  answer?: string;
  rule?: string;
  mode?: string;
}

export async function daemonRespondCommand(
  socketPath: string,
  sessionRef: string,
  requestId: string,
  options: RespondOptions,
): Promise<void> {
  if (!!options.allow === !!options.deny) {
    fail("Specify either --allow or --deny");
  }
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);

    // Name / id-prefix addressing (see resolveSessionRef). A pending request's
    // owning session is always live, so a miss here is a real miss — no point
    // in checking the request list first.
    const resolved = await resolveSessionRef(client, sessionRef);
    if (resolved.kind === "ambiguous") {
      fail(await renderAmbiguousFailure(client, sessionRef, resolved.match));
    }
    if (resolved.kind === "not-found") {
      fail(
        `Session not found or not hosted by this daemon: ${sessionRef}\n${resolved.hint}`,
      );
    }
    const sessionId = resolved.sessionId;

    // The server silently ignores permissionResponse for unknown requestIds —
    // validate first so the user is never misled into thinking approval landed.
    const pending = await listPendingPermissions(client);
    const req = pending.find((r) => r.requestId === requestId);
    if (!req) {
      fail("Request not found or already handled");
    }
    if (req.sessionId && req.sessionId !== sessionId) {
      // Cross-check before notifying; never touch another session's request.
      fail("Session not found or not hosted by this daemon");
    }

    let decision: PermissionDecision;
    if (options.deny) {
      decision = { behavior: "deny", message: options.reason };
    } else {
      // Per-tool auto-completion, mirroring the desktop ConfirmationDialog
      // semantics (spec: 决策并非单一 allow/deny，须按工具智能补全).
      const toolName = req.context.toolName;
      if (toolName === ENTER_PLAN_MODE_TOOL_NAME) {
        decision = { behavior: "allow", newPermissionMode: "plan" };
      } else if (toolName === EXIT_PLAN_MODE_TOOL_NAME) {
        decision = { behavior: "allow", newPermissionMode: "default" };
      } else if (toolName === ASK_USER_QUESTION_TOOL_NAME) {
        if (!options.answer) {
          fail(
            'AskUserQuestion requests require --answer: a JSON object of {question: answer}, or option numbers per question (e.g. "0" or "1,0", see the numbering in `wave daemon status`)',
          );
        }
        const answers = parseAskUserQuestionAnswer(options.answer, req.context);
        decision = { behavior: "allow", message: JSON.stringify(answers) };
      } else {
        decision = { behavior: "allow" };
      }

      if (options.rule) decision.newPermissionRule = options.rule;
      if (options.mode) {
        if (!PERMISSION_MODES.includes(options.mode as PermissionMode)) {
          fail(
            `Invalid permission mode: ${options.mode} (options: ${PERMISSION_MODES.join(", ")})`,
          );
        }
        decision.newPermissionMode = options.mode as PermissionMode;
      }
    }

    // Mirror desktop stdioAgent.sendPermissionResponse: envelope sessionId
    // present, decision built from the pending request's tool.
    client.notify("permissionResponse", { requestId, decision }, sessionId);
    console.log(`Handled approval request: ${requestId}`);
  } catch (err) {
    fail(`wave daemon respond failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(0);
}

// ── abort ─────────────────────────────────────────────────────

export async function daemonAbortCommand(
  socketPath: string,
  sessionRef: string,
): Promise<void> {
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);
    // Name / id-prefix addressing (see resolveSessionRef).
    const resolved = await resolveSessionRef(client, sessionRef);
    if (resolved.kind === "ambiguous") {
      fail(await renderAmbiguousFailure(client, sessionRef, resolved.match));
    }
    const sessionId =
      resolved.kind === "found" ? resolved.sessionId : sessionRef;
    const init = await attachSession(client, sessionId, {
      ...(resolved.kind === "not-found" ? { notFoundHint: resolved.hint } : {}),
    });
    // abortMessage is idempotent: a no-op on idle sessions, interrupts
    // in-flight generation (incl. subagents / bash / slash / queued messages)
    // otherwise (spec: 中断幂等，无需先确认是否正在生成).
    await client.request("abortMessage", undefined, init.sessionId);
    console.log(`Aborted session: ${sessionId}`);
  } catch (err) {
    fail(`wave daemon abort failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(0);
}

// ── destroy ────────────────────────────────────────────────────

export interface DestroyOptions {
  /** Also remove the session's git worktree before destroying (protocol removeWorktree). */
  removeWorktree?: boolean;
}

/** Run one git command and return trimmed stdout (rejects on git failure). */
function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFileHidden("git", args, { cwd }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

/**
 * Resolve the worktree hosting `sessionCwd` for removal, mirroring the
 * values protocol createWorktree returns: worktree path via
 * `git rev-parse --show-toplevel` and repoRoot = the MAIN repo root (where
 * git worktree/branch operations run from). Refuses to remove the main working
 * tree: a plain session is not a worktree, and the protocol's path-containment
 * check would pass trivially while removeWorktree's fs.rmSync fallback could
 * delete the whole repository.
 *
 * The branch comes from `createdBranch` (the session's creation-time snapshot,
 * see `SessionEntry.createdWorktreeBranch`) or from the worktree's path layout
 * — never from `git branch --show-current`. That last one answers "what is
 * checked out here now", and an agent that ran `git checkout <other-branch>`
 * inside the worktree makes it name the user's branch: deleting that would
 * throw away commits reachable from nowhere else while the `worktree-<name>`
 * branch stays behind as the orphan (aligned with Claude Code, which deletes
 * the branch it recorded when it created the worktree).
 */
async function resolveWorktreeForRemoval(
  sessionCwd: string,
  createdBranch?: string,
): Promise<{
  path: string;
  branch: string;
  repoRoot: string;
  hookBased: boolean;
}> {
  let worktreePath: string;
  try {
    worktreePath = await runGit(sessionCwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error(
      `Cannot remove worktree: ${sessionCwd} is not inside a git repository`,
    );
  }
  const repoRoot = getGitMainRepoRoot(sessionCwd);
  if (path.resolve(worktreePath) === path.resolve(repoRoot)) {
    throw new Error(
      `Refusing to remove the main working tree: ${repoRoot} (not a linked worktree)`,
    );
  }
  // Hook-based worktrees (created via a WorktreeCreate hook) are removed by the
  // WorktreeRemove hook — mirror createWorktree's own hookBased decision so
  // removal never runs `git worktree remove` on a hook-managed worktree.
  const config = loadMergedWaveConfig(repoRoot);
  const hookBased = hasWorktreeCreateHook(config?.hooks);
  // Empty when neither record can name the branch: removal then deletes the
  // worktree and keeps every branch, rather than guessing at one. A name that
  // came from the path layout is only a candidate — `removeWorktree` asks git
  // whether this repository really has that branch before deleting anything.
  const branch =
    createdBranch ||
    worktreeCreationBranch({ path: worktreePath, repoRoot }) ||
    "";
  return { path: worktreePath, branch, repoRoot, hookBased };
}

/**
 * Report a worktree that removal left on disk.
 *
 * Two things must be true at once: the session IS destroyed (so this cannot read
 * as a failed command), and the leftover directory must be visible without
 * digging through `~/.wave/logs/daemon.log` (which is where `removeWorktree`
 * puts its only trace of it). Stderr carries the warning and the manual cleanup
 * commands, because the branch is deliberately kept for the leftover checkout.
 */
function reportSurvivingWorktree(worktree: {
  path: string;
  branch: string;
  repoRoot: string;
}): void {
  console.error(describeWorktreeSurvival(worktree));
}

/**
 * Destroy a hosted session (protocol destroy, idempotent — a session not in
 * the daemon's in-memory registry is a harmless no-op). Unlike status / send /
 * abort there is no attach step: destroy is a pure registry operation keyed by
 * the envelope sessionId, so unknown sessions succeed without touching disk.
 *
 * With --remove-worktree the session's git worktree is resolved from its
 * sessionCwd (getSessionInfo) and validated **first** — the refusals (not a
 * repository / this is the main working tree) must leave the session intact —
 * but the session is destroyed **before** the worktree directory is removed.
 * The order is the fix for issue #2763: the session's own processes (a Bash
 * shell, a test runner, `node --watch`) hold the worktree as their cwd, and
 * Windows refuses to delete a directory a live process sits in — so removing it
 * first "succeeded" in the report while the directory and its branch were still
 * there. `agent.destroy()` kills those processes; only then is the directory
 * deletable. On POSIX both orders work, which is exactly why this went unnoticed.
 *
 * The worktree line reports what happened, not what was attempted: `removeWorktree`
 * is best-effort, so a surviving directory (and the branch kept for it) is
 * reported on stderr with the commands that finish the job instead of a
 * "Removed worktree" line for something that is still on disk.
 */
export async function daemonDestroyCommand(
  socketPath: string,
  sessionRef: string,
  options: DestroyOptions = {},
): Promise<void> {
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);
    // Name / id-prefix addressing (see resolveSessionRef). A miss keeps the
    // idempotent no-op below — an unknown reference is not an error here (spec:
    // 销毁幂等) — but says so on stderr instead of letting a typo look like a
    // successful destroy.
    const resolved = await resolveSessionRef(client, sessionRef);
    if (resolved.kind === "ambiguous") {
      fail(await renderAmbiguousFailure(client, sessionRef, resolved.match));
    }
    if (resolved.kind === "not-found") {
      console.error(resolved.hint);
    }
    const sessionId =
      resolved.kind === "found" ? resolved.sessionId : sessionRef;
    // Resolve before destroying: both refusals inside mean "do nothing at
    // all", and a session that is already gone cannot be resolved any more.
    let worktree:
      | Awaited<ReturnType<typeof resolveWorktreeForRemoval>>
      | undefined;
    if (options.removeWorktree) {
      const info = (await client.request(
        "getSessionInfo",
        undefined,
        sessionId,
      )) as { sessionCwd: string; worktreeBranch?: string };
      worktree = await resolveWorktreeForRemoval(
        info.sessionCwd,
        info.worktreeBranch,
      );
    }
    await client.request("destroy", undefined, sessionId);
    console.log(`Destroyed session: ${sessionId}`);
    if (worktree) {
      try {
        // `removed` is undefined when talking to a daemon from before it
        // reported an outcome (the daemon outlives CLI upgrades): then the old
        // unconditional line is all this client can honestly say.
        const reply = (await client.request("removeWorktree", {
          path: worktree.path,
          branch: worktree.branch,
          repoRoot: worktree.repoRoot,
          hookBased: worktree.hookBased,
        })) as { removed?: boolean } | undefined;
        if (reply?.removed === false) {
          reportSurvivingWorktree(worktree);
        } else {
          // An empty branch means nothing could name the branch the worktree
          // was created on — the worktree is gone and every branch was kept,
          // which the caller must be able to see rather than guess at.
          console.log(
            `Removed worktree: ${worktree.path} (branch: ${worktree.branch || "none deleted"})`,
          );
        }
      } catch (err) {
        // The session is already gone, so reporting a failed `destroy` here
        // would send the caller to retry something that cannot succeed (the id
        // no longer resolves). Say what is true and how to finish by hand.
        console.error(`Worktree removal failed: ${(err as Error).message}`);
        reportSurvivingWorktree(worktree);
      }
    }
  } catch (err) {
    fail(`wave daemon destroy failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(0);
}

// ── rename ─────────────────────────────────────────────────────

/**
 * `wave daemon rename <会话> <新名字>` — set a session's name.
 *
 * The name is the session's existing title (`customTitle`), written through the
 * same `renameSession` RPC the desktop app's sidebar uses, so the rename shows up
 * everywhere that reads the transcript (and survives a daemon restart). Works on
 * any session this machine knows: a live one keeps the title in memory and
 * writes it back at its next flush point, a session that is only on disk gets
 * the `custom-title` entry appended directly.
 *
 * Unlike `create`, a duplicate name is warned about rather than refused: the
 * whole point of `rename` is to *fix* addressing, so the caller must learn that
 * the name it picked will not address one session alone. The rename is still
 * applied (titles may repeat) — and so is a `create` that picks a taken name,
 * because neither command can know which of the two the user meant to keep.
 */
export async function daemonRenameCommand(
  socketPath: string,
  sessionRef: string,
  newName: string,
): Promise<void> {
  const validated = normalizeSessionName(newName);
  if ("error" in validated) {
    fail(`Invalid session name: ${validated.error}`);
  }
  const name = validated.name;
  let client: SocketClient | undefined;
  try {
    client = await connectDaemonOrExit(socketPath);
    const resolved = await resolveSessionRef(client, sessionRef);
    if (resolved.kind === "ambiguous") {
      fail(await renderAmbiguousFailure(client, sessionRef, resolved.match));
    }
    if (resolved.kind === "not-found") {
      fail(
        `Session not found or not hosted by this daemon: ${sessionRef}\n${resolved.hint}`,
      );
    }
    if (resolved.name !== name) {
      const takenBy = await takenSessionNames(client);
      if (takenBy.includes(name)) {
        console.error(
          `Warning: another session is already named "${name}"; addressing either of them by that name will report an ambiguity`,
        );
      }
    }
    await client.request("renameSession", {
      sessionId: resolved.sessionId,
      workdir: resolved.workdir,
      title: name,
    });
    console.log(`Renamed session: ${resolved.sessionId} -> ${name}`);
  } catch (err) {
    fail(`wave daemon rename failed: ${(err as Error).message}`);
  } finally {
    await client?.dispose();
  }
  process.exit(0);
}

// ── stop / restart ─────────────────────────────────────────────

/** How long stop/restart wait for a running daemon to exit (mutable so tests can shorten it). */
export const daemonStopTimeout = { ms: 10_000 };
const DAEMON_STOP_POLL_INTERVAL_MS = 200;

/** Connect to the daemon socket without starting one; undefined when it is not running. */
export async function connectDaemonIfRunning(
  socketPath: string,
): Promise<SocketClient | undefined> {
  try {
    return await connectDaemon(socketPath);
  } catch {
    return undefined;
  }
}

/** Poll until the daemon socket stops accepting connections (the daemon exited). */
async function waitForDaemonExit(socketPath: string): Promise<void> {
  const deadline = Date.now() + daemonStopTimeout.ms;
  while (Date.now() < deadline) {
    const client = await connectDaemonIfRunning(socketPath);
    if (!client) return;
    client.dispose();
    await sleep(DAEMON_STOP_POLL_INTERVAL_MS);
  }
  throw new Error(
    `daemon did not exit within ${daemonStopTimeout.ms}ms (socket still accepting connections)`,
  );
}

/**
 * Gracefully stop a running daemon: send the `shutdown` RPC (the daemon
 * destroys every session — each agent saves its transcript — then removes its
 * socket file and exits) and wait for the socket to disappear. Never starts a
 * daemon. Returns whether one was running (false = idempotent no-op).
 * Throws when a running daemon fails to exit in time.
 */
async function stopDaemon(socketPath: string): Promise<boolean> {
  const client = await connectDaemonIfRunning(socketPath);
  if (!client) return false;
  try {
    // The daemon may drop the socket before responding to the RPC — the wait
    // below is the source of truth, so any request error is fine.
    await client.request("shutdown").catch(() => {});
  } finally {
    client.dispose();
  }
  await waitForDaemonExit(socketPath);
  return true;
}

/**
 * Gracefully stop the daemon (spec: daemon-command.md stop/restart). Sends the
 * `shutdown` RPC so sessions are destroyed and transcripts flushed before the
 * process exits — not a pkill. Idempotent: with no daemon running it prints
 * "Daemon is not running" and exits 0 without starting one.
 */
export async function daemonStopCommand(socketPath: string): Promise<void> {
  let stopped = false;
  try {
    stopped = await stopDaemon(socketPath);
  } catch (err) {
    fail(`wave daemon stop failed: ${(err as Error).message}`);
  }
  console.log(stopped ? "Daemon stopped" : "Daemon is not running");
  process.exit(0);
}

/**
 * Restart the daemon (spec: daemon-command.md stop/restart — the main scenario
 * is restarting after a CLI upgrade so the fresh daemon runs the new code).
 * A running daemon is gracefully stopped first (shutdown RPC + wait), then a
 * fresh daemon is started on demand from the current CLI; when none is
 * running this just starts one. Exits 1 with a clear error if the daemon
 * cannot be stopped or the fresh one does not come up.
 *
 * Remote control rides through the restart (spec: 场景 7): the state is sampled
 * **before** the stop — once the process is gone there is nothing left to ask —
 * and, when it was `online` / `connecting`, the fresh daemon is told to dial
 * again, carrying the stored label so the phone's row keeps its name.
 * Two deliberate limits:
 *
 * - **Only this path.** The sample lives in this function's scope and nowhere
 *   else: boot, and the on-demand start every other subcommand performs when the
 *   socket is missing, must never turn remote control on. A persisted "it was on
 *   last time" marker would be read at process start and would become exactly the
 *   auto-start this machine no longer wants, so there is none (see
 *   `remote/remoteControlRestore.ts`). The one thing read from
 *   `remote-control.json` here is the display name, which carries no intent.
 * - **Never changes the exit code, never prints the banner.** The restart itself
 *   already succeeded, so a failed restore is a stderr warning with a command the
 *   user can run by hand; the success line is one line, with no page address or
 *   QR code (that belongs to `wave remote-control on`).
 */
export async function daemonRestartCommand(socketPath: string): Promise<void> {
  // Sampled off a connection that never starts a daemon: "is it running" and
  // "was the switch on" are separate questions, and a restart of a machine with
  // no daemon must stay a plain start.
  let keepRemoteControl = false;
  const sampling = await connectDaemonIfRunning(socketPath);
  if (sampling) {
    keepRemoteControl = shouldRestoreRemoteControl(
      await sampleRemoteControlState(sampling),
    );
    sampling.dispose();
  }

  let wasRunning = false;
  try {
    wasRunning = await stopDaemon(socketPath);
  } catch (err) {
    fail(`wave daemon restart failed: ${(err as Error).message}`);
  }
  // connectDaemonOrExit starts a daemon when the socket is absent and retries
  // until it comes up (exit 1 with the spec'd error on timeout).
  const client = await connectDaemonOrExit(socketPath);
  try {
    console.log(wasRunning ? "Daemon restarted" : "Daemon started");
    if (keepRemoteControl) {
      // The label the machine registered with: a fresh daemon has no name of its
      // own, and the phone's row would lose it on every restart otherwise.
      const restored = await restoreRemoteControl(
        client,
        readStoredRemoteControlName(),
      );
      const reason = restored.reason ?? "unknown reason";
      if (restored.ok) {
        console.log("Remote control restored (online)");
      } else if (restored.retrying) {
        // Still dialing: the daemon keeps retrying inside its own bounded
        // window, so re-dialing by hand would throw away a link that may be
        // about to come up. Point at the read-only command instead.
        console.error(
          `Remote control is still connecting (${reason}). The daemon keeps retrying in the background — check \`wave remote-control status\`.`,
        );
      } else {
        // stderr, not stdout: the restart succeeded, and scripts reading stdout
        // must not start believing it failed.
        console.error(
          `Remote control was not restored (${reason}). Turn it back on with \`wave remote-control on\`.`,
        );
      }
    }
  } finally {
    client.dispose();
  }
  process.exit(0);
}
