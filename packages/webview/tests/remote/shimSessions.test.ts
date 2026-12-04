/**
 * The remote page's shim, driven the way a browser drives it: a stub WebSocket
 * on one side, the shared UI's `acquireVsCodeApi()` on the other.
 *
 * The shim ships as plain browser JS with no build step and no module system, so
 * the tests load the shipped file itself (`remote/shim.js`) rather than a copy —
 * what is under test is the thing that ships.
 *
 * The relay is device-level: one socket carries every session the serving
 * process holds, and the envelope's `sessionId` is the only thing that says
 * which conversation a frame belongs to. So the interesting cases here are all
 * about *misattribution* — another session's frames, a switch that overtakes an
 * in-flight reply, a stale pin from the address.
 *
 * Scope split with the sibling `shim.test.ts`: that file owns the login hop
 * (`location.replace`, which jsdom performs as a no-op), this one owns everything
 * that goes over the socket. jsdom is what makes the latter drivable — real
 * promises, timers and `window.dispatchEvent` for the host→page direction.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const SHIM = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../remote/shim.js"),
  "utf8",
);

type Frame = Record<string, unknown>;

/** 远控页一页的条数（`remote/shim.js` 的 `CONFIG.firstPageLimit` 默认值）。 */
const PAGE_LIMIT = 60;

const SESSIONS = [
  {
    sessionId: "s-old",
    sessionCwd: "/tmp/other",
    lastActiveAt: "2026-10-14T09:00:00.000Z",
  },
  {
    sessionId: "s-new",
    sessionCwd: "/repo",
    customTitle: "登录页",
    lastActiveAt: "2026-10-14T10:00:00.000Z",
  },
];

const SEED = { id: "m1", role: "user", blocks: [] };

/** A request waiting on the machine, in the shape `listPendingPermissions` returns. */
const QUESTION_PENDING = {
  requestId: "req-auq",
  context: {
    toolName: "AskUserQuestion",
    toolInput: { questions: [{ question: "先做哪个？" }] },
  },
};

/** The same shape for an ordinary tool approval, which needs no options to be
 *  answerable — it is here to pin the card arithmetic, not the dialog. */
const BASH_PENDING = {
  requestId: "req-bash",
  context: { toolName: "Bash", toolInput: { command: "rm -rf build" } },
};

/** Stands in for the relay's socket: frames out are recorded, frames in are pushed. */
class FakeSocket {
  static opened: FakeSocket[] = [];
  readonly sent: string[] = [];
  readyState = 0;
  /**
   * 机器会自己答的那几个读：页面发出就回，省得每条用例都手答一遍。
   *
   * `getViewMode` / `getCompactTranscript` 是快照里与其余几个读并行的第四、五个
   * 读（`settings.json` 顶层 `viewMode` / 实验开关的紧凑转录档位）：真机器总会答，
   * 不答的话整份快照就等在那里，`setInitialState` 永远不发出。要观察这几次读本身
   * （取值、老机器 `-32601`）的用例自己接管。
   */
  autoAnswer: Record<string, unknown> = {
    getViewMode: "default",
    getCompactTranscript: false,
  };
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }

  send(line: string) {
    this.sent.push(line);
    const frame = JSON.parse(line) as Frame;
    const method = frame.method as string;
    if (!(method in this.autoAnswer)) return;
    const result = this.autoAnswer[method];
    // 岔开一拍再回：此刻页面自己的 promise 链还在跑，回包得像网络上那样晚到。
    queueMicrotask(() => {
      this.onmessage?.({
        data: JSON.stringify({
          id: frame.id,
          method: "result",
          params: { result },
        }),
      });
    });
  }

  /** The relay completed the handshake. */
  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  /** The relay pushed one frame at the page. */
  receive(frame: Frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  frames(): Frame[] {
    return this.sent.map((line) => JSON.parse(line) as Frame);
  }

  /** Requests for one method, in the order they went out. */
  framesFor(method: string): Frame[] {
    return this.frames().filter((frame) => frame.method === method);
  }
}

let messageListeners: Array<(event: MessageEvent) => void> = [];

/**
 * Load the page in a browser-like environment and complete the handshake — unless
 * the caller passes `handshake: false` to observe the pre-handshake state itself.
 */
function startPage(search: string, handshake = true) {
  const posted: Frame[] = [];
  const listener = (event: MessageEvent) => posted.push(event.data as Frame);
  messageListeners.push(listener);
  window.addEventListener("message", listener);

  window.history.replaceState({}, "", "/remote/" + search);
  window.localStorage.setItem("token", "sso-token");

  new Function(SHIM)();
  const socket = FakeSocket.opened[FakeSocket.opened.length - 1];
  // 这台机器认识「默认视图档位」这个读（`settings.json` 顶层 `viewMode`）：它是快照里
  // 与其余三个读并行的第四个读，机器总会答。用例只关心别的行为，所以默认自己答掉；
  // 要观察这一次读的用例（取值、老机器 `-32601`）自己接管。
  socket.autoAnswer = { getViewMode: "default", getCompactTranscript: false };
  if (handshake) {
    socket.open();
    socket.receive({ type: "auth_ok" });
  }

  const answered = new Set<unknown>();
  return {
    socket,
    posted,
    api: (
      window as unknown as {
        acquireVsCodeApi(): { postMessage(msg: unknown): void };
      }
    ).acquireVsCodeApi(),
    /** How many requests for `method` the page has sent so far. */
    requests: (method: string) => socket.framesFor(method).length,
    /**
     * Reply to the oldest unanswered request for `method`, as the machine would,
     * and let the page take its next step before returning.
     *
     * The machine answers in the JSON-RPC envelope — `{id, method:"result",
     * params:{result}}` (see `RemoteControlService.sendResult`) — not with a
     * bare `result` field. The bare shape is what an earlier version of this
     * harness used, and it is exactly the shape the page could not read: every
     * reply silently resolved to `undefined`.
     */
    async answer(method: string, result: unknown) {
      const frame = nextFrame(method);
      socket.receive({ id: frame.id, method: "result", params: { result } });
      await flush();
      return frame;
    },
    /** Refuse the oldest unanswered request for `method`, as a machine would. */
    async refuse(method: string, message: string, code = -32603) {
      const frame = nextFrame(method);
      socket.receive({
        id: frame.id,
        method: "error",
        params: { code, message },
      });
      await flush();
      return frame;
    },
  };

  function nextFrame(method: string) {
    const frame = socket
      .framesFor(method)
      .find((candidate) => !answered.has(candidate.id));
    if (!frame) throw new Error(`the page never sent a ${method} request`);
    answered.add(frame.id);
    return frame;
  }
}

/**
 * Give the page a service-worker container, so the worker's two messages can be
 * delivered to it. jsdom has none, which would leave the shim's
 * `navigator.serviceWorker` branch dead in this file — and that branch is what
 * carries a tapped notification (spec remote-pwa 场景 5).
 */
let workerStub: { value: unknown; configurable: true } | undefined;

function installWorker() {
  let handler: ((event: MessageEvent) => void) | undefined;
  const value = {
    register: () => Promise.resolve({}),
    addEventListener: (type: string, fn: (event: MessageEvent) => void) => {
      if (type === "message") handler = fn;
    },
  };
  Object.defineProperty(window.navigator, "serviceWorker", {
    value,
    configurable: true,
  });
  workerStub = { value, configurable: true };
  return {
    deliver(data: unknown) {
      if (!handler)
        throw new Error("the page never listened for worker messages");
      handler({ data } as MessageEvent);
    },
  };
}

/** Let the promises inside the shim settle. */
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
}

/** The last message the page handed to the shared UI. */
function lastPosted(page: { posted: Frame[] }) {
  return page.posted[page.posted.length - 1];
}

/**
 * Answer the newest request for `method` on `socket`, as the machine would.
 *
 * A reconnect replaces the socket, so the harness' `answer` — bound to the socket
 * the page started on — does not apply to anything sent after it, and the shim
 * ignores frames from a socket that is no longer the current one.
 */
function answerOn(socket: FakeSocket, method: string, result: unknown) {
  const frames = socket.framesFor(method);
  socket.receive({
    id: frames[frames.length - 1]?.id,
    method: "result",
    params: { result },
  });
}

/** The status line's close (×), or null when the line is not on screen. */
function statusClose(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    '#remote-status button[aria-label="关闭"]',
  );
}

/** One of the status line's actions, by its label. */
function statusAction(label: string): HTMLButtonElement | null {
  const buttons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("#remote-status button"),
  );
  return buttons.find((button) => button.textContent === label) ?? null;
}

/**
 * Drop the link the way a sleeping phone does, and let the page's retry open the
 * next one. Everything from here on goes over the returned socket.
 *
 * The retry backoff doubles per drop (2s → 4s → …, capped at 30s), so the wait
 * is advanced adaptively — a test that reconnects twice still lands.
 */
async function reconnect(current: FakeSocket) {
  current.onclose?.({ code: 1006 });
  const before = FakeSocket.opened.length;
  for (let waited = 0; waited < 31000; waited += 500) {
    await vi.advanceTimersByTimeAsync(500);
    if (FakeSocket.opened.length > before) break;
  }
  const next = FakeSocket.opened[FakeSocket.opened.length - 1];
  next.open();
  next.receive({ type: "auth_ok" });
  await flush();
  return next;
}

/** Answer the reads a reconnect makes — messages by delta, the states from
 *  their own registries — as the machine would. */
async function answerRereads(socket: FakeSocket, requests: Frame[] = []) {
  answerOn(socket, "getMessages", { messages: [] });
  answerOn(socket, "listDaemonSessions", { sessions: SESSIONS });
  answerOn(socket, "getSessionInfo", {
    sessionId: "s-new",
    permissionMode: "default",
  });
  answerOn(socket, "listPendingPermissions", { requests });
  answerOn(socket, "getWorkflowRuns", { runs: [] });
  await flush();
}

/**
 * Boot + mount (webviewReady) + first snapshot, i.e. the page as the phone sees it.
 *
 * `permissionMode` is what the machine answers the snapshot's session-state read
 * with; `family` adds the rest of the state family the same reply carries
 * (scenario 26 — `contextUsagePercent` is stripped out of it and attached to the
 * `getMessages` reply, where the machine actually puts it). Every re-alignment
 * asks for these — the adapter only pushes the *changes* — so a harness that
 * stayed silent would leave those reads to time out and put a warning on the
 * suite's stderr.
 *
 * `firstPage` is what the machine answers the snapshot's `getMessages` with —
 * 上翻的开关就挂在它的 `hasMore` 上，所以需要「还有更早」的用例从这里给。
 */
async function openPage(
  search = "?host=h-1",
  permissionMode = "default",
  family: Frame = {},
  firstPage: Frame = { messages: [SEED] },
) {
  const page = startPage(search);
  await flush();
  page.api.postMessage({ command: "webviewReady" });
  await flush();
  await page.answer("listDaemonSessions", { sessions: SESSIONS });
  const { contextUsagePercent, ...info } = family as {
    contextUsagePercent?: number;
  };
  await page.answer("getSessionInfo", {
    sessionId: "s-new",
    permissionMode,
    ...info,
  });
  const pull = await page.answer("getMessages", {
    ...firstPage,
    ...(typeof contextUsagePercent === "number" ? { contextUsagePercent } : {}),
  });
  await page.answer("listPendingPermissions", { requests: [] });
  // 工作流运行：没有变化推送源，所以每条对齐路径各读一次（`/workflows` 弹窗
  // 的数据）。答空表即可——本轮用例不关心它，但不答会留下超时警告。
  await page.answer("getWorkflowRuns", { runs: [] });
  return { page, pull };
}

/**
 * The page with a session picked and its messages in hand, but no snapshot: the
 * chain died on its last read, so `setInitialState` never went out and the app
 * has nothing on screen.
 *
 * This — not a page with an empty registry — is what tells the two alignment
 * behaviours apart: a page with no session at all falls back to a full pull even
 * down the delta path, so it would look right either way.
 */
async function openHalfway() {
  const page = startPage("?host=h-1");
  await flush();
  page.api.postMessage({ command: "webviewReady" });
  await flush();
  answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
  await flush();
  answerOn(page.socket, "getSessionInfo", {
    sessionId: "s-new",
    permissionMode: "default",
  });
  await flush();
  answerOn(page.socket, "getMessages", { messages: [SEED] });
  await flush();
  await page.refuse("listPendingPermissions", "电脑侧没有响应");

  expect(
    page.posted.some((message) => message.command === "setInitialState"),
  ).toBe(false);
  return page;
}

beforeEach(() => {
  FakeSocket.opened = [];
  messageListeners = [];
  // A real page load starts from a fresh document; jsdom reuses one, and the
  // shim's status banner is a plain DOM node it never removes on teardown.
  document.getElementById("remote-status")?.remove();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.useFakeTimers();
});

afterEach(() => {
  for (const listener of messageListeners) {
    window.removeEventListener("message", listener);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  // The one stub this file installs by hand: a page load that has no worker
  // container must not inherit one from the test before it.
  if (workerStub) {
    Reflect.deleteProperty(window.navigator, "serviceWorker");
    workerStub = undefined;
  }
});

describe("remote page shim", () => {
  test("sends the handshake first and holds every request behind it", async () => {
    const page = startPage("?host=h-1", false);
    page.socket.open();

    // The relay parses **every** frame as `auth` while the connection is
    // unauthenticated, and a parse failure is a permanent 4003 — so the
    // handshake owns the first frame.
    expect(page.socket.frames()).toEqual([
      {
        type: "auth",
        credential: { type: "sso", token: "sso-token" },
        version: "",
      },
    ]);

    // The app mounts before the handshake is answered; its requests wait.
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    expect(page.socket.frames()).toHaveLength(1);

    page.socket.receive({ type: "auth_ok" });
    await flush();
    expect(page.requests("listDaemonSessions")).toBe(1);
  });

  test("a machine that cannot list its sessions says so instead of going blank", async () => {
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();

    // The likeliest cause is a machine older than this page: the page is served
    // centrally, so the method sits behind the machine's own remote allowlist and
    // the relay's version floor is what is supposed to catch the mismatch first.
    await page.refuse("listDaemonSessions", "Method not allowed");

    expect(document.getElementById("remote-status")?.textContent).toContain(
      "读不到电脑侧的会话列表",
    );
  });

  /**
   * The first read failing is the one failure the page cannot wait out: with no
   * list there is no session, so the page is blank until something asks again.
   * `SNAPSHOT_RETRY_MS` is what asks, and these cases pin both halves — the
   * steps it spends on its own, and the 「重试」 it leaves behind (spec
   *「首屏读失败能自己恢复」场景 1–3 / 6).
   */
  test("a failed first read retries by itself, and the retry can land", async () => {
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();

    // A machine that is up but briefly not answering. Nothing worth asking the
    // user about: the page spends the first step of the schedule instead.
    await page.refuse("listDaemonSessions", "电脑侧没有响应");
    await page.answer("listPendingPermissions", { requests: [] });
    expect(page.requests("listDaemonSessions")).toBe(1);

    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(page.requests("listDaemonSessions")).toBe(2);

    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    await flush();
    answerOn(page.socket, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    await flush();
    answerOn(page.socket, "listPendingPermissions", { requests: [] });
    await flush();
    answerOn(page.socket, "getWorkflowRuns", { runs: [] });
    await flush();

    // The retry is not a partial one: the whole first screen comes up, session
    // included, and the line goes away with the reason it gave.
    const snapshots = page.posted.filter(
      (message) => message.command === "setInitialState",
    );
    expect(snapshots[snapshots.length - 1]).toMatchObject({
      session: { id: "s-new" },
    });
    expect(document.getElementById("remote-status")).toBeFalsy();

    // And the page now counts as having a first screen: the next realignment is
    // a delta on top of it (`since`), not another full pull.
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    visibility.mockRestore();

    const deltas = page.socket.framesFor("getMessages");
    expect(deltas[deltas.length - 1]?.params).toMatchObject({ since: SEED.id });
  });

  test("three automatic steps, then the line only says why", async () => {
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();

    await page.refuse("listDaemonSessions", "电脑侧没有响应");
    await page.answer("listPendingPermissions", { requests: [] });

    // 2s → 4s → 8s. Bounded on purpose: a machine that is up but never answers
    // would otherwise have the phone repeat one failure for as long as the tab
    // stays open.
    for (const step of [2000, 4000, 8000]) {
      const before = page.requests("listDaemonSessions");
      await vi.advanceTimersByTimeAsync(step);
      await flush();
      expect(page.requests("listDaemonSessions")).toBe(before + 1);
      await page.refuse("listDaemonSessions", "电脑侧没有响应");
      await page.answer("listPendingPermissions", { requests: [] });
    }

    // Four asks in total: the first read and the three steps, nothing more.
    expect(page.requests("listDaemonSessions")).toBe(4);
    await vi.advanceTimersByTimeAsync(16000);
    await flush();
    expect(page.requests("listDaemonSessions")).toBe(4);

    // What is left on screen is the reason and the close — no button to press
    // (2026-10-29). The ways back re-run the snapshot anyway: coming back to
    // the page, or remounting it.
    expect(statusAction("重试")).toBeNull();
    expect(statusClose()).not.toBeNull();
    expect(
      document.getElementById("remote-status-text")?.textContent,
    ).toContain("读不到电脑侧的会话列表");
  });

  test("a machine that refuses the method is not retried", async () => {
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();

    // `-32601` is the machine's own allowlist answering "no such method": the
    // same answer every time, so a retry only buries the reason.
    await page.refuse("listDaemonSessions", "Method not allowed", -32601);
    await page.answer("listPendingPermissions", { requests: [] });

    await vi.advanceTimersByTimeAsync(20000);
    await flush();

    expect(page.requests("listDaemonSessions")).toBe(1);
    expect(statusAction("重试")).toBeNull();
    expect(
      document.getElementById("remote-status-text")?.textContent,
    ).toContain("读不到电脑侧的会话列表");
  });

  test("coming back to the foreground rebuilds a first screen that never landed", async () => {
    const page = await openHalfway();

    // jsdom reports its own `prerender`; a phone coming back is `visible`.
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    visibility.mockRestore();

    // Not a delta: a delta extends a snapshot, and the app never got one, so the
    // whole first screen is asked for again — the list included (spec 场景 4).
    expect(page.requests("listDaemonSessions")).toBe(2);

    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    await flush();
    answerOn(page.socket, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    await flush();
    answerOn(page.socket, "listPendingPermissions", { requests: [] });
    await flush();
    answerOn(page.socket, "getWorkflowRuns", { runs: [] });
    await flush();

    const snapshots = page.posted.filter(
      (message) => message.command === "setInitialState",
    );
    expect(snapshots[snapshots.length - 1]).toMatchObject({
      session: { id: "s-new" },
    });
  });

  test("a re-mounted app rebuilds it too", async () => {
    const page = await openHalfway();

    // The app re-mounted, so its reducer is empty and so is this page's picture
    // of it: the same rebuild as the other two alignment paths.
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    await flush();
    answerOn(page.socket, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    await flush();
    answerOn(page.socket, "listPendingPermissions", { requests: [] });
    await flush();
    answerOn(page.socket, "getWorkflowRuns", { runs: [] });
    await flush();

    // One, because this page never had a snapshot: a delta would have painted
    // nothing at all.
    expect(
      page.posted.filter((message) => message.command === "setInitialState"),
    ).toHaveLength(1);
  });

  test("a reconnect rebuilds it rather than sending a delta into nothing", async () => {
    const page = await openHalfway();
    const next = await reconnect(page.socket);

    answerOn(next, "listDaemonSessions", { sessions: SESSIONS });
    await flush();
    answerOn(next, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await flush();
    answerOn(next, "getMessages", { messages: [SEED] });
    await flush();
    answerOn(next, "listPendingPermissions", { requests: [] });
    await flush();
    answerOn(next, "getWorkflowRuns", { runs: [] });
    await flush();

    expect(
      page.posted.filter((message) => message.command === "setInitialState"),
    ).toHaveLength(1);
  });

  test("says what is missing when the page has no enterprise login", async () => {
    window.history.replaceState({}, "", "/remote/?host=h-1");
    window.localStorage.setItem("token", "");

    new Function(SHIM)();
    // Boot asks whether the enterprise gave it anything to renew with before it
    // decides the credential is missing, so the verdict lands a turn later.
    await flush();

    // Nothing to connect with, so nothing is attempted.
    expect(FakeSocket.opened).toHaveLength(0);
    expect(document.getElementById("remote-status")?.textContent).toContain(
      "请先在企业端登录",
    );
  });

  test("boots with the auth frame and lists the sessions the process is running", async () => {
    const page = startPage("?host=h-1");
    await flush();

    // No address to configure: the page is served from the relay's own domain.
    expect(page.socket.url).toBe(
      "ws://localhost:3000/v1/hosts/ws/h-1/subscribe",
    );
    expect(page.socket.frames()[0]).toEqual({
      type: "auth",
      credential: { type: "sso", token: "sso-token" },
      version: "",
    });

    page.api.postMessage({ command: "webviewReady" });
    await flush();

    // The list is the machine's live registry, never the on-disk transcripts:
    // reading requires the session to be live in the serving process, so a disk
    // entry would fail the moment it is tapped.
    expect(page.requests("listSessions")).toBe(0);
    expect(page.requests("listDaemonSessions")).toBe(1);

    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    // The snapshot chain's session-state read (scenario 26) sits between the
    // registry and the message pull.
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });

    // Most recently active wins: the page cannot see the computer's screen, so
    // that is the only ordering signal it has.
    const pull = await page.answer("getMessages", { messages: [SEED] });
    expect(pull.sessionId).toBe("s-new");
    // The first page is sized by the frame BUDGET, not by "300 looks like
    // enough": at the measured 5.7 KB/message a page of 60 ≈ 0.34 MB stays
    // inside the 512 KiB budget, so it arrives whole — a page over that budget
    // gets trimmed by the machine, and the relay drops an over-buffer frame
    // without an error.
    expect(pull.params).toEqual({ limit: PAGE_LIMIT });

    await page.answer("listPendingPermissions", { requests: [] });

    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      session: { id: "s-new", workdir: "/repo", customTitle: "登录页" },
      sessions: [{ id: "s-new" }, { id: "s-old", workdir: "/tmp/other" }],
      // The relay authenticated this page with the machine's own credential;
      // there is no separate phone login to satisfy.
      isAuthenticated: true,
    });
  });

  test("drops another session's frames, its approval card included", async () => {
    const { page } = await openPage();
    const before = page.posted.length;

    page.socket.receive({
      method: "assistantMessageAdded",
      params: { message: { id: "other-1" } },
      sessionId: "s-old",
    });
    expect(page.posted.slice(before)).toHaveLength(0);

    page.socket.receive({
      method: "assistantMessageAdded",
      params: { message: { id: "mine-1" } },
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toMatchObject({
      command: "appendMessage",
      message: { id: "mine-1" },
    });

    // An approval in another conversation is a fact — but its *card* is not
    // deliverable: the card says the tool and its input, never which conversation
    // asked, so answering it here answers in someone else's context (the
    // 2026-10-15 report) and can even hide this conversation's own card behind
    // it. The wait surfaces on the session list instead.
    page.socket.receive({
      method: "permissionRequest",
      params: { requestId: "r1", context: { toolName: "AskUserQuestion" } },
      sessionId: "s-old",
    });
    expect(
      page.posted.filter((message) => message.command === "showConfirmation"),
    ).toHaveLength(0);
    expect(lastPosted(page)).toMatchObject({
      command: "updateSessionStatus",
      waiting: ["s-old"],
      running: [],
    });

    // The same frame for the conversation on screen is still a card, and it is
    // named as belonging to this one: 「待确认」 on the list covers the rest.
    page.socket.receive({
      method: "permissionRequest",
      params: { requestId: "r2", context: { toolName: "Bash" } },
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toMatchObject({
      command: "showConfirmation",
      confirmationId: "r2",
      toolName: "Bash",
    });
  });

  test("another conversation's answer re-reads the waiting markers", async () => {
    const { page } = await openPage();
    page.socket.receive({
      method: "permissionRequest",
      params: { requestId: "r1", context: { toolName: "Bash" } },
      sessionId: "s-old",
    });
    expect(lastPosted(page)).toMatchObject({
      command: "updateSessionStatus",
      waiting: ["s-old"],
    });

    // 别条会话的卡本来就没弹（上面那条口径），要收的是列表上的「待确认」标记。
    // 就地删 id 答不了「这个会话还有没有别的请求」，所以重读一次。
    const readsBefore = page.requests("listPendingPermissions");
    page.socket.receive({
      method: "permissionResolved",
      params: { requestId: "r1" },
      sessionId: "s-old",
    });
    await flush();
    expect(page.requests("listPendingPermissions")).toBe(readsBefore + 1);

    await page.answer("listPendingPermissions", { requests: [] });
    expect(lastPosted(page)).toMatchObject({
      command: "updateSessionStatus",
      waiting: [],
    });
  });

  test("a snapshot keeps another conversation's approval out of the card queue", async () => {
    const { page } = await openPage();

    // The registry reports every session's requests, and this is the path a cold
    // start takes — the one the user reported seeing another conversation's
    // `AskUserQuestion` on. Only the requests owned by the session on screen
    // become cards; the others become the list's 「待确认」 marker.
    const next = await reconnect(page.socket);
    await answerRereads(next, [
      { ...QUESTION_PENDING, sessionId: "s-old" },
      { ...BASH_PENDING, sessionId: "s-new" },
    ]);

    expect(
      page.posted.filter((message) => message.command === "showConfirmation"),
    ).toEqual([
      expect.objectContaining({ confirmationId: "req-bash", toolName: "Bash" }),
    ]);

    // Both owners reach the list, the one whose card was dropped included: that
    // marker is the whole reason the card could be dropped safely.
    expect(
      page.posted.filter(
        (message) => message.command === "updateSessionStatus",
      ),
    ).toContainEqual(expect.objectContaining({ waiting: ["s-old", "s-new"] }));
  });

  test("a request answered elsewhere takes its card down", async () => {
    const { page } = await openPage();
    page.socket.receive({
      method: "permissionRequest",
      params: BASH_PENDING,
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toMatchObject({
      command: "showConfirmation",
      confirmationId: BASH_PENDING.requestId,
    });

    // Answered on the computer (the desktop window, or another host): the request
    // is one, the cards are one per client, so the machine says which one is gone
    // and this page takes only that card down.
    page.socket.receive({
      method: "permissionResolved",
      params: { requestId: BASH_PENDING.requestId },
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toMatchObject({
      command: "hideConfirmation",
      confirmationId: BASH_PENDING.requestId,
    });
  });

  test("a card the machine no longer waits on is taken down by the re-read", async () => {
    const { page } = await openPage();
    page.socket.receive({
      method: "permissionRequest",
      params: BASH_PENDING,
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toMatchObject({ command: "showConfirmation" });

    // 链路断过一段时间、又连回来：断开期间答掉的那条通知已经丢了，只有重读
    // 待审批能说「它已经不在」（spec remote/remote-web.md 场景 17）—— 卡不能
    // 就这么挂在页面上。
    const next = await reconnect(page.socket);
    await answerRereads(next, []);
    expect(
      page.posted.filter((message) => message.command === "hideConfirmation"),
    ).toEqual([
      expect.objectContaining({ confirmationId: BASH_PENDING.requestId }),
    ]);
  });

  test("the session list hears who is waiting and who is running", async () => {
    const { page } = await openPage();
    const markers = () =>
      page.posted.filter(
        (message) => message.command === "updateSessionStatus",
      ) as Array<{ waiting: string[]; running: string[] }>;

    // The snapshot carries the pair with the list it describes (one read, one
    // paint): s-new is generating in the registry, nothing is waiting.
    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", {
      sessions: [
        { sessionId: "s-old", sessionCwd: "/tmp/other" },
        { sessionId: "s-new", sessionCwd: "/repo", isLoading: true },
      ],
    });
    await page.answer("getSessionInfo", { permissionMode: "default" });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      sessionStatus: { waiting: [], running: ["s-new"] },
    });

    // A turn starting in the conversation on screen moves its own marker, without
    // waiting for the next registry read — and the current session is marked too
    // (the desktop sidebar's one deliberate exception: 「我正在看的这条还在不在
    // 跑」 is exactly what a list of conversations has to answer).
    page.socket.receive({
      method: "loadingChange",
      params: { loading: true },
      sessionId: "s-old",
    });
    await flush();
    expect(markers()[markers().length - 1]).toMatchObject({
      running: ["s-new", "s-old"],
    });

    page.socket.receive({
      method: "loadingChange",
      params: { loading: false },
      sessionId: "s-old",
    });
    await flush();
    expect(markers()[markers().length - 1]).toMatchObject({
      running: ["s-new"],
    });
  });

  test("a reconnect re-reads both markers, not only the one with a notification", async () => {
    const { page } = await openPage();

    // 「待确认」 has no transition to catch (the request asked while the link was
    // down) and 「运行中」 is a *state* the registry holds — both come from the two
    // reads every re-alignment already makes, so neither adds an RPC.
    const next = await reconnect(page.socket);
    await answerRereads(next, [{ ...QUESTION_PENDING, sessionId: "s-old" }]);

    expect(
      page.posted.filter(
        (message) => message.command === "updateSessionStatus",
      ),
    ).toContainEqual(
      expect.objectContaining({ waiting: ["s-old"], running: [] }),
    );
  });

  test("the picker switches the page's own view without touching the computer", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();

    // "Show me that conversation here" is answered locally on purpose: the
    // machine's own restoreSession is an *in-place* load, which on a desktop host
    // swaps the conversation the user is looking at.
    expect(page.requests("restoreSession")).toBe(0);

    // The switch re-reads the registry first: a session can end while the picker
    // sits open, and an id that is gone only produces "Session not found".
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });

    const pull = await page.answer("getMessages", {
      messages: [{ id: "old-1", role: "user", blocks: [] }],
    });
    expect(pull.sessionId).toBe("s-old");
    // A switch re-reads from scratch: the window the page held belongs to the
    // session it just left.
    expect(pull.params).toEqual({ limit: PAGE_LIMIT });

    await page.answer("listPendingPermissions", { requests: [] });
    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      session: { id: "s-old" },
      messages: [{ id: "old-1" }],
    });
  });

  test("the switch repaints on the spot, before any reply lands", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();

    // 一个回包都还没有，页面已经切过去了：标题与选中态取自注册表里那一行（本地
    // 就有），消息清空，桌面端恢复会话那层占位挂上（spec remote-web 场景 10
    // 「切换的那一瞬」）。等快照到齐再切 = 整个往返里屏上还是上一条会话。
    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      isRestoring: true,
      messages: [],
      session: { id: "s-old" },
      currentSession: { id: "s-old" },
    });
  });

  test("the three reads after a switch go out together, and the overlay comes down once", async () => {
    const { page } = await openPage();
    const seen = {
      info: page.requests("getSessionInfo"),
      tail: page.requests("getMessages"),
      pending: page.requests("listPendingPermissions"),
    };

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });

    // 三个读互不依赖，一次发齐：串行时这一刻只会有一个在飞，另外两个要等前一个
    // 回来（手机上就是三个往返的空等）。
    expect(page.requests("getSessionInfo")).toBe(seen.info + 1);
    expect(page.requests("getMessages")).toBe(seen.tail + 1);
    expect(page.requests("listPendingPermissions")).toBe(seen.pending + 1);

    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    await page.answer("getMessages", {
      messages: [{ id: "old-1", role: "user", blocks: [] }],
    });
    await page.answer("listPendingPermissions", { requests: [] });

    // 快照落地的那一帧没有 `isRestoring`：占位跟着整份内容一起揭开。
    const snapshots = page.posted.filter(
      (posted) => posted.command === "setInitialState",
    );
    const settled = snapshots[snapshots.length - 1];
    expect(settled).toMatchObject({
      command: "setInitialState",
      messages: [{ id: "old-1" }],
      currentSession: { id: "s-old" },
    });
    expect(settled.isRestoring).toBeUndefined();
  });

  /**
   * 切会话那一拍读失败时，占位**不许揭开**（spec remote-web 场景 10「那一拍读
   * 失败」）。揭开它的是一份空快照，页面随即认为「这条会话本来就是空的」，落成
   * 新对话的欢迎页——用户看到的就是「切过去是一条空对话」。
   *
   * 这一拍也不自己重读（2026-11-26 定）：占位停在原地、原因在状态条上，自愈交给
   * 本来就会重跑整份快照的那几条入口——这里验「回前台」那条。
   */
  test("a switch whose read fails keeps the overlay instead of painting an empty page", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", { permissionMode: "default" });
    await page.answer("listPendingPermissions", { requests: [] });
    const reads = page.requests("getMessages");
    await page.refuse("getMessages", "boom");

    // 屏上仍是那层占位（最后一份 setInitialState 就是切会话时挂上的那份），
    // 原因交给状态条——不是一份「空的首屏」。
    const snapshots = page.posted.filter(
      (posted) => posted.command === "setInitialState",
    );
    expect(snapshots[snapshots.length - 1]).toMatchObject({
      isRestoring: true,
      messages: [],
    });
    expect(document.getElementById("remote-status")?.textContent).toContain(
      "拉取会话失败",
    );

    // 页面不会自己去问：占位挂着的这段时间里一次重读都没有。这里取 2 秒多一点，
    // 是以前那档自动重试的第一拍——那一档已经拿掉，用它只证明「没有」。
    await vi.advanceTimersByTimeAsync(2100);
    await flush();
    expect(page.requests("getMessages")).toBe(reads);
  });

  /**
   * 切回**这次打开期间看过**的那条，也照样从占位起步：页面不在内存里留任何会话
   * 内容（2026-11-28 拿掉了那层「记住最近 8 条会话尾页」的记忆），所以「切回来
   * 会更快」这件事不存在——每条会话都是同一套「清空 + 占位 + 重拉」
   * （spec remote-web 场景 10）。
   */
  test("switching back to a conversation already seen starts from the overlay too", async () => {
    const { page } = await openPage();

    // 先离开 s-new，切到 s-old 并把它读完：s-new 的尾页不再被谁留着。
    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    await page.answer("getMessages", {
      messages: [{ id: "old-1", role: "user", blocks: [] }],
    });
    await page.answer("listPendingPermissions", { requests: [] });

    // 切回 s-new：一个回包都还没有，屏上是空 + 占位，不是它的旧尾页。
    page.api.postMessage({ command: "restoreSession", sessionId: "s-new" });
    await flush();
    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      messages: [],
      isRestoring: true,
      session: { id: "s-new" },
      currentSession: { id: "s-new" },
    });

    // 内容要等这一拍回来：整表替换成权威尾页，占位随之揭开。
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await page.answer("getMessages", {
      messages: [{ id: "m9", role: "user", blocks: [] }],
    });
    await page.answer("listPendingPermissions", { requests: [] });
    const snapshots = page.posted.filter(
      (posted) => posted.command === "setInitialState",
    );
    const settled = snapshots[snapshots.length - 1];
    expect(settled).toMatchObject({
      command: "setInitialState",
      messages: [{ id: "m9" }],
    });
    expect(settled.isRestoring).toBeUndefined();
  });

  /**
   * 点通知的落点（spec remote-pwa 场景 5）：worker 不导航这一页，而是把这一拍
   * 交给它（`wave-open-session`），页面再走会话列表点一行那条同一个切换路径——
   * 所以从通知进来与从列表进来是同一张画面，且没有整页重载（重载等于 PWA 冷启动
   * 一次，屏上一切都得重来）。真去导航的话 jsdom 会留下 `Not implemented:
   * navigation` 的噪音，这套用例静默通过本身就是「没走路由重载」的证据。
   */
  test("a tapped notification switches the page to its session without a reload", async () => {
    const worker = installWorker();
    const { page } = await openPage();

    // 打开时落在 s-new（最近活跃那条），而通知来自 s-old。
    const pulls = page.requests("getMessages");
    worker.deliver({
      type: "wave-open-session",
      hostId: "h-1",
      sessionId: "s-old",
      url: "/remote/?host=h-1&session=s-old",
    });
    await flush();

    // 当场换上目标会话的占位：与列表点一行同一份骨架，一个回包都还没有。
    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      messages: [],
      isRestoring: true,
      currentSession: { id: "s-old" },
    });

    // 目标在这台机器上本来就活着，所以仍然是自己读，不叫机器换会话。
    expect(page.requests("restoreSession")).toBe(0);
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    const pull = await page.answer("getMessages", {
      messages: [{ id: "old-1", role: "user", blocks: [] }],
    });
    expect(pull.sessionId).toBe("s-old");
    expect(pull.params).toEqual({ limit: PAGE_LIMIT });
    await page.answer("listPendingPermissions", { requests: [] });

    expect(page.requests("getMessages")).toBe(pulls + 1);
    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      messages: [{ id: "old-1" }],
      currentSession: { id: "s-old" },
    });
  });

  test("a session that is no longer running is refused, not silently opened", async () => {
    const { page } = await openPage();
    const pulls = page.requests("getMessages");

    page.api.postMessage({ command: "restoreSession", sessionId: "s-gone" });
    await flush();

    expect(page.requests("getMessages")).toBe(pulls);
    expect(document.getElementById("remote-status")?.textContent).toContain(
      "不在电脑侧的运行中",
    );
  });

  test("both spellings of the change signal re-read only what was appended", async () => {
    const { page } = await openPage();

    page.socket.receive({
      method: "messagesChange",
      params: {},
      sessionId: "s-new",
    });
    await flush();
    const delta = await page.answer("getMessages", {
      messages: [{ id: "m2", role: "assistant", blocks: [] }],
    });
    expect(delta.params).toMatchObject({ since: "m1" });
    expect(lastPosted(page)).toMatchObject({
      command: "updateMessages",
      messages: [{ id: "m1" }, { id: "m2" }],
    });

    // A machine older than the rename still says `messagesChanged`; the page
    // speaks both so it stays connectable either way.
    page.socket.receive({
      method: "messagesChanged",
      params: {},
      sessionId: "s-new",
    });
    await flush();
    expect(
      (await page.answer("getMessages", { messages: [] })).params,
    ).toMatchObject({
      since: "m2",
    });

    // The other shape of the same method carries the whole array — a host
    // snapshot, which replaces the window instead of asking for one.
    const pulls = page.requests("getMessages");
    page.socket.receive({
      method: "messagesChange",
      params: { messages: [{ id: "solo", role: "user", blocks: [] }] },
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toMatchObject({
      command: "updateMessages",
      messages: [{ id: "solo" }],
    });
    expect(page.requests("getMessages")).toBe(pulls);
  });

  test("a ?session= pin is honored while that session is live, else the newest wins", async () => {
    const pinned = startPage("?host=h-1&session=s-old");
    await flush();
    pinned.api.postMessage({ command: "webviewReady" });
    await flush();
    await pinned.answer("listDaemonSessions", { sessions: SESSIONS });
    await pinned.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    expect(
      (await pinned.answer("getMessages", { messages: [] })).sessionId,
    ).toBe("s-old");

    // The pin is a name, not an authority: it never makes an unopened session
    // openable.
    const stale = startPage("?host=h-1&session=s-gone");
    await flush();
    stale.api.postMessage({ command: "webviewReady" });
    await flush();
    await stale.answer("listDaemonSessions", { sessions: SESSIONS });
    await stale.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    expect(
      (await stale.answer("getMessages", { messages: [] })).sessionId,
    ).toBe("s-new");
  });

  test("a page that arrives mid-turn still offers the stop button", async () => {
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();

    // The turn has been running since before this page existed. `loadingChange`
    // is a *transition* — the one that started this turn was delivered to
    // nobody — so the machine's registry is the only place the page can learn
    // it is mid-turn.
    await page.answer("listDaemonSessions", {
      sessions: [{ ...SESSIONS[1], isLoading: true }, SESSIONS[0]],
    });
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    expect(page.posted).toContainEqual({ command: "startStreaming" });
    expect(
      page.posted.find((message) => message.command === "setInitialState"),
    ).toMatchObject({ isStreaming: true });

    // A phone has no Escape key, so this flag is the only way to reach the
    // abort — and the abort has to actually go out.
    page.api.postMessage({ command: "abortMessage" });
    await flush();
    expect(page.requests("abortMessage")).toBe(1);
  });

  test("backgrounds the running turn from the message button", async () => {
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: [SESSIONS[0]] });
    await page.answer("getSessionInfo", {
      sessionId: SESSIONS[0].sessionId,
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    // 助手消息上的那颗按钮（spec ui/remote-control.md「页面能执行的那批宿主命令」
    // 场景 11）：手机没有 Ctrl/Cmd+B，所以这条 RPC 必须真的走出去——它是这个动作在
    // 页面上唯一的入口。
    page.api.postMessage({ command: "backgroundCurrentTask" });
    await flush();
    expect(page.requests("backgroundCurrentTask")).toBe(1);
  });

  test("serves /btw as a side question and routes its stream back to the panel", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "askBtw", question: "今天几号" });
    await flush();

    // 一条 RPC，带当前会话 —— 页面这一侧不再把它当普通消息发出去
    //（spec remote/remote-web.md「Web 页也能用 /btw 旁路提问」场景 1/2）。
    expect(page.socket.framesFor("askBtw")).toEqual([
      {
        id: expect.any(Number),
        method: "askBtw",
        params: { question: "今天几号" },
        sessionId: "s-new",
      },
    ]);
    expect(page.requests("sendMessage")).toBe(0);

    // 流式尾部：宿主的 `btwContent` 带 question，页面的面板靠它判归属——少了
    // 这个字段，切会话后迟到的增量会画进新问题的面板里。
    page.socket.receive({
      method: "btwContent",
      params: { question: "今天几号", content: "10 月 20", type: "content" },
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toEqual({
      command: "btwStream",
      question: "今天几号",
      type: "content",
      content: "10 月 20",
    });

    await page.answer("askBtw", "**10 月 20 日**");
    expect(lastPosted(page)).toEqual({
      command: "btwResponse",
      question: "今天几号",
      answer: "**10 月 20 日**",
    });
  });

  test("carries the follow-up history and the requestId across the bridge", async () => {
    const { page } = await openPage();

    // 多轮追问（spec「Webview 端继续提问」）：页面生成的历史与 requestId 必须
    // 原样到宿主，回执与流式增量再把 requestId 带回来——面板靠它归位。
    page.api.postMessage({
      command: "askBtw",
      question: "那明天呢",
      requestId: "btw-2",
      history: [{ question: "今天几号", answer: "10 月 20 日" }],
    });
    await flush();

    expect(page.socket.framesFor("askBtw")[0].params).toEqual({
      question: "那明天呢",
      requestId: "btw-2",
      history: [{ question: "今天几号", answer: "10 月 20 日" }],
    });

    page.socket.receive({
      method: "btwContent",
      params: {
        question: "那明天呢",
        requestId: "btw-2",
        content: "10 月 21",
        type: "content",
      },
      sessionId: "s-new",
    });
    expect(lastPosted(page)).toEqual({
      command: "btwStream",
      question: "那明天呢",
      requestId: "btw-2",
      type: "content",
      content: "10 月 21",
    });

    await page.answer("askBtw", "**10 月 21 日**");
    expect(lastPosted(page)).toEqual({
      command: "btwResponse",
      question: "那明天呢",
      requestId: "btw-2",
      answer: "**10 月 21 日**",
    });
  });

  test("carries the side-chat segment id, and drops the segment when the panel closes", async () => {
    const { page } = await openPage();

    // 段标识（spec「侧聊分段与上下文冻结」）：同一段侧聊每一轮带同一个值，关闭
    // 面板时页面再发一条 closeBtw 让宿主释放那一段冻结的前缀。
    page.api.postMessage({
      command: "askBtw",
      question: "今天几号",
      requestId: "btw-1",
      segmentId: "btwseg-1",
    });
    await flush();
    expect(page.socket.framesFor("askBtw")[0].params).toEqual({
      question: "今天几号",
      requestId: "btw-1",
      segmentId: "btwseg-1",
    });

    page.api.postMessage({ command: "closeBtw", segmentId: "btwseg-1" });
    await flush();

    expect(page.socket.framesFor("closeBtw")).toEqual([
      {
        id: expect.any(Number),
        method: "closeBtw",
        params: { segmentId: "btwseg-1" },
        sessionId: "s-new",
      },
    ]);
    // 没有回执：面板已经丢弃这一段，页面不该因为关闭而多出任何消息。
    const postedBefore = page.posted.length;
    await page.answer("closeBtw", null);
    expect(page.posted.length).toBe(postedBefore);
  });

  test("a /btw the machine cannot run ends on screen instead of loading forever", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "askBtw", question: "今天几号" });
    await flush();

    // 前台 CLI 会话（`RemoteControlCliHost`）还没接这个方法：它回的是
    // `REMOTE_HOST_UNSUPPORTED`（-32011），与「通道不放行」(-32601) 是两回事，
    // 页面据此说「这台电脑上的会话还不支持」，而不是停在加载中。
    const frame = page.socket.framesFor("askBtw")[0];
    page.socket.receive({
      id: frame.id,
      method: "error",
      params: {
        code: -32011,
        message: "Not implemented by a foreground CLI session: askBtw",
      },
    });
    await flush();

    expect(lastPosted(page)).toEqual({
      command: "btwError",
      question: "今天几号",
      error: "这台电脑上的会话还不支持附带提问",
    });
  });

  test("keeps waiting on /btw forever, because a turn has no budget", async () => {
    const { page } = await openPage();
    page.api.postMessage({ command: "askBtw", question: "今天几号" });
    await flush();

    // 回执只在整轮答完之后才发（与 sendMessage / compact 同族），而整轮没有上界：
    // 这类方法根本不设时限（20s 会误报超时，任何一个更大的数字也只是把误报推后）。
    await vi.advanceTimersByTimeAsync(60000);
    await vi.advanceTimersByTimeAsync(3600000);
    expect(
      page.posted.filter((message) => message.command === "btwError"),
    ).toHaveLength(0);
  });

  test("switching into a session that is already generating shows its stop button", async () => {
    const { page } = await openPage();
    expect(
      page.posted.filter((message) => message.command === "startStreaming"),
    ).toHaveLength(0);

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", {
      sessions: [SESSIONS[1], { ...SESSIONS[0], isLoading: true }],
    });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      session: { id: "s-old" },
      isStreaming: true,
    });

    // The other direction still comes from the transition: once the page is
    // listening, `loadingChange` is the cheapest and most current signal. (The
    // marker broadcast rides along with it, hence the filter rather than
    // `lastPosted` — see 「the session list hears who is waiting…」.)
    page.socket.receive({
      method: "loadingChange",
      params: { loading: false },
      sessionId: "s-old",
    });
    expect(
      page.posted.filter((message) => message.command === "endStreaming"),
    ).toHaveLength(1);
  });

  test("a reconnect re-reads the busy state a message delta cannot carry", async () => {
    const { page } = await openPage();

    // The phone slept and the socket dropped; the turn the user comes back to
    // starts while nobody is listening.
    const next = await reconnect(page.socket);

    // Each half is re-read from its own source: the messages by delta, the state
    // from the registry. (A third read — the pending approvals — goes out here
    // too; it is the subject of the tests further down.)
    answerOn(next, "getMessages", { messages: [] });
    answerOn(next, "listDaemonSessions", {
      sessions: [{ ...SESSIONS[1], isLoading: true }],
    });
    await flush();

    expect(page.posted).toContainEqual({ command: "startStreaming" });
  });

  test("a turn has no reply budget at all, so no length of silence is a failed send", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { page } = await openPage();

    page.api.postMessage({ command: "sendMessage", text: "跑一个长任务" });
    await flush();
    // The machine took the message; the turn is running, so the page can see the
    // send landed (and the composer already offers the stop entry).
    page.socket.receive({
      method: "loadingChange",
      params: { loading: true },
      sessionId: "s-new",
    });
    await flush();

    // `sendMessage`'s reply is sent when the whole turn is over, and a turn has
    // no upper bound: it loops through tools for as long as the work takes — hours,
    // if that is what the work is — and it parks indefinitely on an approval
    // nobody has answered yet. So there is no budget to outlive: not the read
    // one, not any turn one. Every step below must leave the conversation alone.
    await vi.advanceTimersByTimeAsync(20000);
    await vi.advanceTimersByTimeAsync(300000);
    await vi.advanceTimersByTimeAsync(3600000);

    expect(
      page.posted.filter((message) => message.command === "updateNoticeBlock"),
    ).toHaveLength(0);
    // Not even a console trace: there is nothing wrong to report.
    expect(warn.mock.calls.flat().join(" ")).not.toContain("sendMessage");
    warn.mockRestore();
  });

  test("a send whose reply is lost is not reported either — not even with no turn running", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "sendMessage", text: "hi" });
    await flush();

    // The reply is a one-shot frame: if the link drops between the request and the
    // end of the turn, it is gone for good (neither end re-delivers it), and the
    // entry simply never settles. That silence used to be reported as 「还没有回执」,
    // which reads as 「没发出去」 and is the line users resend on — so the turn one
    // never happened. It must stay silent on both budgets now that the turn one
    // is gone.
    await vi.advanceTimersByTimeAsync(20000);
    await vi.advanceTimersByTimeAsync(300000);
    await vi.advanceTimersByTimeAsync(3600000);

    expect(
      page.posted.filter((message) => message.command === "updateNoticeBlock"),
    ).toHaveLength(0);
    expect(document.getElementById("remote-status")?.textContent).toBeFalsy();
  });

  test("a control指令 that never gets a reply says so instead of failing silently", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "abortMessage" });
    await flush();

    // Stop / switch tier / compact all end in a state the message stream carries
    // back, so their success needs no reply — while their failure used to be an
    // empty `.catch`. A phone has no Escape key and no terminal, so 「点了暂停但没
    // 反应」 had nowhere at all to be explained.
    await vi.advanceTimersByTimeAsync(20000);

    expect(document.getElementById("remote-status")?.textContent).toContain(
      "暂停指令没有回执",
    );
  });

  test("a read still gets the short budget", async () => {
    const { page } = await openPage();
    const before = page.posted.length;

    page.api.postMessage({ command: "requestSlashCommands" });
    await flush();

    // The default tier is unchanged: a read the machine answers at once is still
    // reported within 20s, so a machine that is not answering stays visible.
    await vi.advanceTimersByTimeAsync(20000);

    expect(page.posted.slice(before)).toContainEqual(
      expect.objectContaining({ command: "slashCommandsError" }),
    );
  });

  test("an approval that arrives while the link is down is re-read on reconnect", async () => {
    const { page } = await openPage();

    // The model asks for an approval while nobody is subscribed. The remote path
    // drops notifications rather than buffering them (`RemoteControlService`:
    // nothing to serve while the link is down), so this one is not late — it is
    // never sent at all.
    const next = await reconnect(page.socket);

    // The delta a reconnect pulls carries no approvals, so the registry is the
    // only place this card can come from.
    await answerRereads(next, [QUESTION_PENDING]);

    // The options are the half the user reported missing: with no card, the list
    // shows the tool block (name and icon) and nothing to tap — which reads as a
    // turn that has stopped for no reason. Killing the app "fixed" it because a
    // cold start's snapshot reads the same registry.
    expect(
      page.posted.filter((message) => message.command === "showConfirmation"),
    ).toEqual([
      expect.objectContaining({
        confirmationId: "req-auq",
        toolName: "AskUserQuestion",
        toolInput: { questions: [{ question: "先做哪个？" }] },
      }),
    ]);
  });

  test("a re-read does not put up a second card for an approval the page already has", async () => {
    const { page } = await openPage();

    // It arrived the ordinary way, while the page was listening…
    page.socket.receive({
      method: "permissionRequest",
      params: BASH_PENDING,
      sessionId: "s-new",
    });
    await flush();

    // …and the machine is still waiting on it, so every reconnect reports it
    // again. The page's reducer appends (`SHOW_CONFIRMATION`), so re-posting the
    // same id would leave two cards standing for one approval — and the dialog
    // only ever shows the first, so the second could never be answered.
    let current = page.socket;
    for (let i = 0; i < 2; i++) {
      current = await reconnect(current);
      await answerRereads(current, [BASH_PENDING]);
    }

    expect(
      page.posted.filter((message) => message.command === "showConfirmation"),
    ).toHaveLength(1);
  });

  test("an app that re-mounted is handed the cards it lost", async () => {
    const { page } = await openPage();
    page.socket.receive({
      method: "permissionRequest",
      params: BASH_PENDING,
      sessionId: "s-new",
    });
    await flush();

    // The page re-mounted, so its own list is empty again — while this shim still
    // remembers handing that card over. What this side believes about the page is
    // exactly what has to go: otherwise the one approval the machine is waiting on
    // is the one thing the fresh page never hears about.
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    answerOn(page.socket, "listPendingPermissions", {
      requests: [BASH_PENDING],
    });
    await flush();

    expect(
      page.posted.filter((message) => message.command === "showConfirmation"),
    ).toHaveLength(2);
  });

  test("an answer lost on the way out leaves an approval that can still be answered", async () => {
    const { page } = await openPage();
    page.socket.receive({
      method: "permissionRequest",
      params: BASH_PENDING,
      sessionId: "s-new",
    });
    await flush();

    // The user taps 允许. The page hides its card in the same tick
    // (`handleConfirmation` hides optimistically), and the answer itself is a
    // notification with no reply — so if that frame never lands, the machine is
    // parked on a request no card is offering anymore, and the turn waits with
    // nothing on screen to unblock it.
    page.api.postMessage({
      command: "confirmationResponse",
      confirmationId: "req-bash",
      approved: true,
    });
    await flush();

    const next = await reconnect(page.socket);
    await answerRereads(next, [BASH_PENDING]);

    // Two cards for one id is the correct arithmetic here: the first one belongs
    // to the card the user already answered and the page already hid.
    const cards = page.posted.filter(
      (message) => message.command === "showConfirmation",
    );
    expect(cards).toHaveLength(2);
    expect(cards[1]).toEqual(
      expect.objectContaining({ confirmationId: "req-bash" }),
    );
  });

  test("coming back to the foreground aligns what the page slept through", async () => {
    const { page } = await openPage();
    const before = {
      messages: page.requests("getMessages"),
      sessions: page.requests("listDaemonSessions"),
      pending: page.requests("listPendingPermissions"),
    };

    // jsdom reports its own `prerender` and never changes it; a phone that comes
    // back to the foreground is `visible`, which is what the page acts on.
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");

    // iOS suspends a backgrounded page outright: while it is away nothing is
    // delivered at all — no messages, no busy transitions, no approvals — so
    // coming back to a picture of the past is the only possible outcome unless
    // the page asks again.
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();

    expect(page.requests("getMessages")).toBe(before.messages + 1);
    expect(page.requests("listDaemonSessions")).toBe(before.sessions + 1);
    expect(page.requests("listPendingPermissions")).toBe(before.pending + 1);

    // A first load fires the same event; only a bfcache restore means "you were
    // away and are back".
    window.dispatchEvent(new Event("pageshow"));
    await flush();
    expect(page.requests("getMessages")).toBe(before.messages + 1);

    const restored = new Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    window.dispatchEvent(restored);
    await flush();
    expect(page.requests("getMessages")).toBe(before.messages + 2);

    visibility.mockRestore();
  });

  test("a rename is answered with ok, so the page keeps the new title", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "renameSession",
      sessionId: "s-new",
      title: "登录页 v2",
      requestId: "rename-1",
    });
    await flush();

    const sent = page.socket.framesFor("renameSession")[0];
    expect(sent).toMatchObject({
      params: { title: "登录页 v2" },
      sessionId: "s-new",
    });

    // The shared UI reads `ok !== true` as a failure and rolls the optimistic
    // title back (`useSessionRename`), so a success reply without the flag is a
    // rename that always undoes itself on screen and reports 「重命名失败」.
    await page.answer("renameSession", null);
    expect(lastPosted(page)).toEqual({
      command: "sessionRenamed",
      requestId: "rename-1",
      sessionId: "s-new",
      title: "登录页 v2",
      ok: true,
    });
  });

  test("a rename the machine refuses comes back as a visible failure", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "renameSession",
      sessionId: "s-gone",
      title: "登录页 v2",
      requestId: "rename-2",
    });
    await flush();
    await page.refuse("renameSession", "no such session");

    // An empty `.catch` here would leave the optimistic title on screen with
    // nothing said — i.e. a rename that looks like it worked and did not.
    expect(lastPosted(page)).toEqual({
      command: "sessionRenamed",
      requestId: "rename-2",
      sessionId: "s-gone",
      title: "登录页 v2",
      ok: false,
      error: "no such session",
    });
  });

  test("the slash-command menu is served from the machine's own list", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "requestSlashCommands" });
    await flush();
    const frame = await page.answer("getSlashCommands", {
      commands: [{ id: "c1", name: "/review", description: "复盘这次改动" }],
    });

    // `surface` 是这台机器拼清单的依据：同一个进程也可能同时服务电脑上的会话区，
    // 由它决定这台入口该多出哪几条（spec ui/slash-commands.md「弹窗里的宿主命令
    // 只有一份表」）。页面上能用的那批因此不再靠手打才知道存在。
    expect(frame.params).toEqual({ surface: "remote-page" });

    // Narrowed objects only — the SDK's own command objects carry handlers,
    // which have no business travelling over the relay.
    expect(lastPosted(page)).toEqual({
      command: "slashCommandsResponse",
      commands: [{ id: "c1", name: "/review", description: "复盘这次改动" }],
    });
  });

  test("typing after the slash narrows the menu", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "requestSlashCommands", filterText: "RE" });
    await flush();
    await page.answer("getSlashCommands", {
      commands: [
        { id: "review", name: "/review", description: "复盘这次改动" },
        { id: "rewind", name: "/rewind", description: "回退到之前的用户消息" },
        { id: "tasks", name: "/tasks", description: "查看后台任务" },
      ],
    });

    // 服务端只按入口裁表、不看输入，所以 `/` 后继续打字的过滤落在这一层——判据与
    // 桌面 / VS Code / JB 三个宿主的 handler 一字不差（id / name 的大小写不敏感
    // 子串，描述不参与）。此前这里把 `filterText` 整个丢掉、原样回全量，手机上
    // 接着打字弹窗一条都不减（spec commands/slash-commands.md「命令发现和自动
    // 补全」场景 2）。
    expect(lastPosted(page)).toEqual({
      command: "slashCommandsResponse",
      commands: [
        { id: "review", name: "/review", description: "复盘这次改动" },
        { id: "rewind", name: "/rewind", description: "回退到之前的用户消息" },
      ],
    });
  });

  // ── The permission mode the page displays ────────────────────────
  //
  // The adapter only pushes `permissionModeChange` — a *transition*. A mode
  // picked before the page arrived (or while the link was down, or on the
  // conversation the reader just left) has no transition left to deliver, so the
  // page would keep rendering its own reducer default `default` — 「修改前询问」,
  // a permission the session does not have. `getSessionInfo` carries the value,
  // and every path that re-aligns the page has to read it.

  /** The mode the page was last told to display. The paths that rebuild the
   *  snapshot carry it inside `setInitialState` (the hosts' own snapshots do
   *  the same); the paths that do not rebuild it get a standalone
   *  `updatePermissionMode` post. The last writer wins, in post order. */
  function shownMode(page: { posted: Frame[] }) {
    const updates = page.posted.filter(
      (message) => message.command === "updatePermissionMode",
    );
    if (updates.length) return updates[updates.length - 1].mode;
    const snapshots = page.posted.filter(
      (message) => message.command === "setInitialState",
    );
    // The latest snapshot: a switch rebuilds it, and the one being left is not
    // the conversation on screen any more.
    return snapshots.length
      ? snapshots[snapshots.length - 1].permissionMode
      : undefined;
  }

  test("reads the session's current mode into the first screen", async () => {
    // Built by hand rather than through `openPage`, which answers this read
    // itself: the point here is the request the page makes on its own.
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });

    // Addressed to the session the page just picked — the host answers for the
    // id in the envelope.
    const asked = await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "bypassPermissions",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    expect(asked.sessionId).toBe("s-new");
    expect(shownMode(page)).toBe("bypassPermissions");
  });

  test("follows a mode switched while the page is looking at it", async () => {
    const { page } = await openPage();

    page.socket.receive({
      method: "permissionModeChange",
      params: { mode: "acceptEdits" },
      sessionId: "s-new",
    });
    await flush();

    expect(shownMode(page)).toBe("acceptEdits");
  });

  test("re-reads the mode when the reader switches conversation", async () => {
    // The conversation being left is running wide open; the one being opened is
    // not. A switch that only re-pulled the messages would leave the label on
    // the permission of the conversation the reader has left.
    const { page } = await openPage("?host=h-1", "bypassPermissions");
    expect(shownMode(page)).toBe("bypassPermissions");

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    // The switch re-pulls through the same path a cold start uses, so the read
    // goes out again — for the conversation being opened.
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    const asked = await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "plan",
    });
    // The mode now rides the snapshot (the hosts' own snapshots carry it too),
    // so the pull has to complete before the page can show it.
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    expect(asked.sessionId).toBe("s-old");
    expect(shownMode(page)).toBe("plan");
  });

  test("a mode read that lands after a switch cannot repaint the new conversation", async () => {
    // Hand-built: the race needs the first screen's read to still be in flight
    // when the reader switches away.
    const page = startPage("?host=h-1");
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });

    // Oldest first: this reply describes `s-new`, which the page has left.
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "bypassPermissions",
    });
    expect(shownMode(page)).toBeUndefined();

    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    // 首屏那一拍的三个读也是并行发出的（切换时已经在飞）：它们的回包按 token
    // 判据丢掉，但请求本身要答掉，否则切换后的读排在它们后面（`answer` 答最老
    // 的那个未答请求）。
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    expect(shownMode(page)).toBe("default");
  });

  test("a mode switched while the link was down is re-read on reconnect", async () => {
    const { page } = await openPage();
    expect(shownMode(page)).toBe("default");

    const next = await reconnect(page.socket);
    answerOn(next, "getMessages", { messages: [] });
    answerOn(next, "listDaemonSessions", { sessions: SESSIONS });
    answerOn(next, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "bypassPermissions",
    });
    await flush();

    expect(shownMode(page)).toBe("bypassPermissions");
  });

  test("coming back to the foreground dials a waiting link at once", async () => {
    const { page } = await openPage();
    // No news is no element: the banner only exists while something is wrong.
    expect(document.getElementById("remote-status")).toBeFalsy();

    // The link drops the way a sleeping phone's does; the page schedules its
    // first backoff step (2s out).
    page.socket.onclose?.({ code: 4001 });
    expect(document.getElementById("remote-status")?.textContent).toContain(
      "等待上线",
    );
    const before = FakeSocket.opened.length;

    // Half a second later the phone is back in hand: the dial must happen now,
    // not when the armed step expires — a buried page burns no retries anyway,
    // so the wait between "screen on" and "usable again" is pure dead time.
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.opened.length).toBe(before);

    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    visibility.mockRestore();

    expect(FakeSocket.opened.length).toBe(before + 1);
    const next = FakeSocket.opened[FakeSocket.opened.length - 1];
    next.open();
    next.receive({ type: "auth_ok" });
    await flush();
    // And the link is whole again — the mode re-read is part of the same
    // realignment every reconnect gets.
    answerOn(next, "getMessages", { messages: [] });
    answerOn(next, "listDaemonSessions", { sessions: SESSIONS });
    await flush();
    expect(document.getElementById("remote-status")).toBeFalsy();
  });

  test("closing the waiting line covers the whole outage, retry count and all", async () => {
    const { page } = await openPage();

    page.socket.onclose?.({ code: 4001 });
    expect(
      document.getElementById("remote-status-text")?.textContent,
    ).toContain("第 1 次重试");

    statusClose()?.click();
    expect(document.getElementById("remote-status")).toBeFalsy();

    // The next backoff step runs as usual — closing the line mutes its
    // presentation, not the retrying — and it drops again with a different
    // count in the words. 同一条状态已经关掉了：换成「第 2 次」不算新状态。
    await vi.advanceTimersByTimeAsync(2000);
    const next = FakeSocket.opened[FakeSocket.opened.length - 1];
    next.onclose?.({ code: 4001 });
    expect(document.getElementById("remote-status")).toBeFalsy();

    // 反证「页面只是不再报状态」：退避仍在推进，下一条 socket 照样开出来。
    const beforeRetry = FakeSocket.opened.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(FakeSocket.opened.length).toBe(beforeRetry + 1);
  });

  test("an earlier close does not cover a different state", async () => {
    const { page } = await openPage();

    page.socket.onclose?.({ code: 4001 });
    statusClose()?.click();
    expect(document.getElementById("remote-status")).toBeFalsy();

    // 永久拒绝是另一条状态，与「等待上线」分开呈现——关掉一条不等于把这一面
    // 关掉。它同时是用户唯一能读到原因的地方。
    page.socket.onclose?.({ code: 4003 });
    expect(
      document.getElementById("remote-status-text")?.textContent,
    ).toContain("中继拒绝了这个连接");
  });

  test("the mute ends with the outage: the next drop is announced again", async () => {
    const { page } = await openPage();

    page.socket.onclose?.({ code: 4001 });
    statusClose()?.click();

    // 接回就是这条状态的出口（`onopen` 清掉状态面），于是下一次断开是一条新的
    // 状态，照常出现——不是「关过一次就永远安静」。
    const next = await reconnect(page.socket);
    answerOn(next, "getMessages", { messages: [] });
    answerOn(next, "listDaemonSessions", { sessions: SESSIONS });
    await flush();
    expect(document.getElementById("remote-status")).toBeFalsy();

    next.onclose?.({ code: 4001 });
    expect(
      document.getElementById("remote-status-text")?.textContent,
    ).toContain("等待上线");
  });

  test("coming back to the foreground re-reads the mode too", async () => {
    const { page } = await openPage();
    expect(shownMode(page)).toBe("default");

    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();

    expect(page.requests("getSessionInfo")).toBe(2);
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "acceptEdits",
    });
    expect(shownMode(page)).toBe("acceptEdits");
    visibility.mockRestore();
  });

  test("a re-mounted app is told the mode again", async () => {
    const { page } = await openPage("?host=h-1", "bypassPermissions");
    expect(shownMode(page)).toBe("bypassPermissions");

    // The app re-mounted (a pane was rebuilt behind our back) and its reducer
    // started over at `default`; the value it had been told went with it, so
    // "already said so once" is not a reason to stay quiet.
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    answerOn(page.socket, "listPendingPermissions", { requests: [] });
    answerOn(page.socket, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "acceptEdits",
    });
    await flush();

    expect(page.requests("getSessionInfo")).toBe(2);
    expect(shownMode(page)).toBe("acceptEdits");
  });

  test("a machine that refuses the read leaves the mode unshown, not the page broken", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { page } = await openPage();

    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    await page.refuse(
      "getSessionInfo",
      "Method not available over remote control: getSessionInfo",
    );
    visibility.mockRestore();

    // The mode is display-only — the pick itself is a request — so a refusal
    // must not cost the page its session: the reason goes to the log rather
    // than onto the screen, and the page keeps what it had.
    expect(shownMode(page)).toBe("default");
    expect(warn.mock.calls.flat().join(" ")).toContain("会话状态补读失败");
    expect(
      page.posted.some((message) => message.command === "setInitialState"),
    ).toBe(true);
    warn.mockRestore();
  });

  // ── The session-state family (scenario 26) ───────────────────────
  //
  // Mode, todo list, compaction, command running and the queue are all
  // *states*: the adapter pushes their changes, but a page that arrives late
  // (or re-mounted, or slept through the change) has no transition left to
  // hear. `getSessionInfo` carries the family; the snapshot path folds it into
  // `setInitialState`, the paths that do not rebuild the snapshot get the
  // standalone posts. The last member of the family rides for free: the
  // context ring comes off the `getMessages` reply the page was already
  // pulling.

  /** The last post for `command`, if the page was ever told. */
  function lastOf(page: { posted: Frame[] }, command: string) {
    const found = page.posted.filter((message) => message.command === command);
    return found[found.length - 1];
  }

  test("the first screen carries the family as the machine answered it", async () => {
    const tasks = [{ id: "t1", subject: "改规格", status: "in_progress" }];
    const queued = [{ id: "q1", text: "补一条" }];
    const { page } = await openPage("?host=h-1", "bypassPermissions", {
      tasks,
      isCompacting: true,
      isCommandRunning: true,
      queuedMessages: queued,
      contextUsagePercent: 42,
    });

    const snapshot = lastOf(page, "setInitialState");
    expect(snapshot).toMatchObject({
      // Every member is the machine's answer, not the page's default: a
      // first screen that *looks* idle while the machine is mid-compaction
      // with a queue is the bug this family exists for.
      tasks,
      isCompacting: true,
      isCommandRunning: true,
      queuedMessages: queued,
      permissionMode: "bypassPermissions",
    });
    // The ring rides the `getMessages` reply — no read of its own — and it is
    // posted, not folded: the webview keeps it outside the reducer.
    expect(lastOf(page, "contextUsage")).toEqual({
      command: "contextUsage",
      percent: 42,
    });
  });

  test("a re-mounted app is told the whole family again, not just the mode", async () => {
    const { page } = await openPage("?host=h-1", "default", {
      tasks: [{ id: "t1", subject: "改规格", status: "pending" }],
      isCompacting: true,
      queuedMessages: [{ id: "q1", text: "补一条" }],
    });

    page.api.postMessage({ command: "webviewReady" });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    answerOn(page.socket, "listPendingPermissions", { requests: [] });
    answerOn(page.socket, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
      tasks: [],
      isCompacting: false,
      isCommandRunning: false,
      queuedMessages: [],
    });
    await flush();

    // The remounted reducer went back to *all* of its defaults — an empty todo
    // list, no compaction hint, no queue — so a re-read that only fixed the
    // mode would leave the other three stale. The machine now says "empty /
    // not compacting / not running / empty", and all four must arrive.
    expect(lastOf(page, "updateTasks")).toEqual({
      command: "updateTasks",
      tasks: [],
    });
    expect(lastOf(page, "compactionStateChange")).toEqual({
      command: "compactionStateChange",
      isCompacting: false,
    });
    expect(lastOf(page, "updateCommandRunning")).toEqual({
      command: "updateCommandRunning",
      running: false,
    });
    expect(lastOf(page, "updateQueue")).toEqual({
      command: "updateQueue",
      queue: [],
    });
  });

  test("a queue change reaches the webview under the name the webview reads", async () => {
    const { page } = await openPage();

    // The machine's notification calls the list `messages`; the webview's own
    // vocabulary calls it `queue` — the same name the VSCE and desktop hosts
    // send (webview-fixtures). Forwarding the host's name verbatim made the
    // webview read `undefined`, write it into `state.queuedMessages`, and throw
    // in the list render, which unmounts the whole app: the white page a phone
    // showed after being backgrounded and reopened.
    const queued = [{ id: "q1", text: "补一条" }];
    page.socket.receive({
      method: "queuedMessagesChange",
      params: { messages: queued },
      sessionId: "s-new",
    });
    await flush();

    expect(lastOf(page, "updateQueue")).toEqual({
      command: "updateQueue",
      queue: queued,
    });
  });

  test("switching conversations re-reads the family for the one being opened", async () => {
    const { page } = await openPage("?host=h-1", "bypassPermissions", {
      tasks: [{ id: "t1", subject: "旧会话的活", status: "in_progress" }],
      isCompacting: true,
      queuedMessages: [{ id: "q1", text: "旧的" }],
    });

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "plan",
      tasks: [{ id: "t2", subject: "新会话的活", status: "pending" }],
      isCompacting: false,
      isCommandRunning: false,
      queuedMessages: [],
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    // The snapshot rebuilt for the switch carries the new conversation's
    // family — the previous one's todo list and queue must not follow the
    // reader across.
    const snapshot = lastOf(page, "setInitialState");
    expect(snapshot).toMatchObject({
      tasks: [{ id: "t2", subject: "新会话的活", status: "pending" }],
      isCompacting: false,
      isCommandRunning: false,
      queuedMessages: [],
      permissionMode: "plan",
    });
  });

  test("a machine older than this page cannot have its fields written as empty", async () => {
    // Scenario 26's version-skew rule: a reply without the new fields is
    // 「this build cannot say」, not 「the machine has none」. Writing them
    // absent would clobber a value the page already holds with `undefined` —
    // the todo list the machine pushed a moment ago would blink away.
    const { page } = await openPage(); // family omitted from the reply entirely

    expect(lastOf(page, "updateTasks")).toBeUndefined();
    expect(lastOf(page, "compactionStateChange")).toBeUndefined();
    expect(lastOf(page, "updateCommandRunning")).toBeUndefined();
    expect(lastOf(page, "updateQueue")).toBeUndefined();
    // The snapshot still has to say *something* on first paint; the neutral
    // values are the fallback for 「cannot ask」, not the machine's answer.
    expect(lastOf(page, "setInitialState")).toMatchObject({
      tasks: [],
      isCompacting: false,
      isCommandRunning: false,
      queuedMessages: [],
    });

    // Same rule on the standalone re-read (a remount here): the machine that
    // cannot answer the family must not get its absence written either.
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    answerOn(page.socket, "getMessages", { messages: [SEED] });
    answerOn(page.socket, "listDaemonSessions", { sessions: SESSIONS });
    answerOn(page.socket, "listPendingPermissions", { requests: [] });
    answerOn(page.socket, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await flush();

    expect(lastOf(page, "updateTasks")).toBeUndefined();
    expect(lastOf(page, "compactionStateChange")).toBeUndefined();
    expect(lastOf(page, "updateCommandRunning")).toBeUndefined();
    expect(lastOf(page, "updateQueue")).toBeUndefined();
  });

  // ── 基准目录 ───────────────────────────────────────────────────
  //
  // webview 把 read/write/edit 标题里的 `file_path` 相对化
  // （`src/utils/messageUtils.ts` 的 `toRelativePath(filePath, workdir)`），基准
  // 就是它手里的 `state.workdir`。这一端过去从不给这个值，页面便落到「没有
  // workdir → 原样显示绝对路径」那一支 —— 同一条 Read 在电脑上是 `src/foo.ts`，
  // 在手机上是整条绝对路径（spec ui/message-rendering-system.md「工具文件路径
  // 相对化显示」）。取的是注册表的 `sessionCwd`，与 `@file` 拼接同一份事实。

  test("首屏快照把这条会话的目录一并交给页面", async () => {
    const { page } = await openPage();

    // s-new 是最近活跃的那条，注册表里带着它的 `sessionCwd`。
    expect(lastOf(page, "setInitialState")).toMatchObject({
      workdir: SESSIONS[1].sessionCwd,
    });
  });

  test("就地换会话不重画快照，基准目录得单独补一次", async () => {
    const { page } = await openPage();
    page.posted.length = 0;

    page.socket.receive({
      method: "sessionIdChange",
      params: { sessionId: "s-old" },
    });
    await flush();

    // 不补这一下，工具标题会继续按上一条会话的目录相对化。
    expect(lastOf(page, "updateWorkdir")).toEqual({
      command: "updateWorkdir",
      workdir: SESSIONS[0].sessionCwd,
    });
  });

  test("a state read that lands after a switch cannot repaint the new conversation", async () => {
    // The guard in `refreshSessionState`: the request names the session it was
    // asked for, and a reader who moved on before the reply landed must not be
    // shown the conversation they left — its wide-open mode, its todo list.
    const { page } = await openPage("?host=h-1", "default");

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "bypassPermissions",
      tasks: [{ id: "t1", subject: "旧会话的活", status: "in_progress" }],
      isCompacting: true,
      queuedMessages: [{ id: "q1", text: "旧的" }],
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    // The resume read goes out for s-old…
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    // …its other reads get answered; the session-state one stays in flight.
    await page.answer("getMessages", { messages: [] });
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("listPendingPermissions", { requests: [] });

    // …and the reader switches before its reply lands.
    page.api.postMessage({ command: "restoreSession", sessionId: "s-new" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });

    // Oldest first: this reply describes s-old, which the page has left.
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "bypassPermissions",
      tasks: [{ id: "t1", subject: "旧会话的活", status: "in_progress" }],
      isCompacting: true,
      queuedMessages: [{ id: "q1", text: "旧的" }],
    });
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
      tasks: [],
      isCompacting: false,
      isCommandRunning: false,
      queuedMessages: [],
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    visibility.mockRestore();

    // Nothing was *posted* — the family rides the snapshots, and the stale
    // reply must contribute neither the mode nor any family member.
    expect(
      page.posted.filter(
        (message) => message.command === "updatePermissionMode",
      ),
    ).toEqual([]);
    expect(lastOf(page, "updateTasks")).toBeUndefined();
    expect(lastOf(page, "compactionStateChange")).toBeUndefined();
    // And the view is the conversation being read now.
    expect(shownMode(page)).toBe("default");
  });

  test("a reconnect realigns the context ring from the delta it was already pulling", async () => {
    const { page } = await openPage("?host=h-1", "default", {
      contextUsagePercent: 30,
    });

    const next = await reconnect(page.socket);
    answerOn(next, "getMessages", { messages: [], contextUsagePercent: 87 });
    answerOn(next, "listDaemonSessions", { sessions: SESSIONS });
    answerOn(next, "listPendingPermissions", { requests: [] });
    answerOn(next, "getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await flush();

    // The ring moves with the resync reply itself: a reconnect that pulled a
    // delta anyway needs no read of its own to fix a stale percentage.
    expect(lastOf(page, "contextUsage")).toEqual({
      command: "contextUsage",
      percent: 87,
    });
  });

  // ── 发起新会话（spec「Web 端也能发起新会话」）──────────────────
  //
  // The dialog is the page's own UI; the shim ferries four whitelisted RPCs.
  // All four are session-less utility calls: the envelope must NOT carry the
  // page's current sessionId, and the machine-side gate strips `initialize`
  // down to `workdir`/`permissionMode` regardless of what the page sends.

  test("lists a machine directory without tying the call to the open session", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "newSessionListDirs",
      dir: "~",
      requestId: "dirs-1",
    });
    await flush();

    const asked = page.socket.framesFor("listDirectories")[0];
    expect(asked).toMatchObject({ params: { dir: "~" } });
    // A session-less call: creating/browsing must work from an empty view too.
    expect(asked.sessionId).toBeUndefined();

    await page.answer("listDirectories", {
      resolvedPath: "/home/u",
      dirs: ["repos", "docs"],
    });
    expect(lastPosted(page)).toEqual({
      command: "newSessionDirs",
      requestId: "dirs-1",
      resolvedPath: "/home/u",
      dirs: ["repos", "docs"],
    });
  });

  test("a missing or unreadable directory comes back as an error, not an empty list", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "newSessionListDirs",
      dir: "/nope",
      requestId: "dirs-2",
    });
    await flush();
    await page.refuse("listDirectories", "目录不存在或不可读：/nope");

    expect(lastPosted(page)).toEqual({
      command: "newSessionDirs",
      requestId: "dirs-2",
      error: "目录不存在或不可读：/nope",
    });
  });

  test("branches are fetched for the picked workdir", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "newSessionListBranches",
      workdir: "/repo",
      requestId: "br-1",
    });
    await flush();

    const branchFrame = page.socket.framesFor("listGitBranches")[0];
    expect(branchFrame).toMatchObject({ params: { workdir: "/repo" } });
    expect(branchFrame.sessionId).toBeUndefined();

    await page.answer("listGitBranches", {
      branches: ["main", "dev"],
      current: "main",
    });
    expect(lastPosted(page)).toEqual({
      command: "newSessionBranches",
      requestId: "br-1",
      result: { branches: ["main", "dev"], current: "main" },
    });
  });

  test("lists this machine's recent workdirs on request, without a session", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "getRecentWorkdirs", requestId: "rw-1" });
    await flush();

    const frame = page.socket.framesFor("getRecentWorkdirs")[0];
    // 机器级读：不能绑在页面正在看的那条会话上（会话全删光时它照样要能问）。
    expect(frame.sessionId).toBeUndefined();

    await page.answer("getRecentWorkdirs", { dirs: ["/repo", "/tmp/other"] });
    expect(lastPosted(page)).toEqual({
      command: "recentWorkdirsResponse",
      requestId: "rw-1",
      dirs: ["/repo", "/tmp/other"],
    });
  });

  test("answers an empty list when the machine is too old to have one", async () => {
    const { page } = await openPage();

    page.api.postMessage({ command: "getRecentWorkdirs", requestId: "rw-2" });
    await flush();
    await page.refuse(
      "getRecentWorkdirs",
      "Method not available over remote control",
    );

    // 旧版电脑：页面只按活会话派生的那些列，而不是把「没有这项能力」显示成错。
    expect(lastPosted(page)).toMatchObject({
      command: "recentWorkdirsResponse",
      requestId: "rw-2",
      dirs: [],
    });
  });

  test("lists disk sessions for /resume as a host-level read, capped by limit", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "listResumeSessions",
      requestId: "rs-1",
      limit: 2,
    });
    await flush();

    // 磁盘会话是**整台机器**的事实，跟页面正在看哪一条无关：信封里没有
    // sessionId（与 listDirectories 同档的 host 级读）。
    const list = page.socket.framesFor("listAllSessions")[0];
    expect(list).toMatchObject({ params: {} });
    expect(list.sessionId).toBeUndefined();

    await page.answer("listAllSessions", {
      sessions: [
        { id: "d-1", workdir: "/repo", lastActiveAt: "2026-10-30T10:00:00Z" },
        { id: "d-2", workdir: "/other", lastActiveAt: "2026-10-29T10:00:00Z" },
        { id: "d-3", workdir: "/old", lastActiveAt: "2026-10-28T10:00:00Z" },
      ],
    });

    // 上限在页面这一侧落实：超预算的回执在机器侧是**报错**而不是截断（截断一份
    // 会话列表等于给手机一份「哪些会话存在」的假话），所以只能先少要。
    expect(lastPosted(page)).toMatchObject({
      command: "resumeDiskSessions",
      requestId: "rs-1",
      sessions: [{ id: "d-1" }, { id: "d-2" }],
    });
  });

  test("restoring a disk session creates a NEW session seeded from it", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "resumeDiskSession",
      requestId: "rd-1",
      sessionId: "disk-1",
      workdir: "/old/repo",
    });
    await flush();

    // 打开一条磁盘会话 = 新建一条并从那份历史恢复。**不是** `restoreSession`：
    // 那是原地载入，会换掉电脑侧正在跑的那条（spec 场景 3）。
    const init = page.socket.framesFor("initialize")[0];
    expect(init).toMatchObject({
      params: { workdir: "/old/repo", restoreSessionId: "disk-1" },
    });
    expect(init.sessionId).toBeUndefined();

    await page.answer("initialize", {
      sessionId: "s-restored",
      currentWorkdir: "/old/repo",
      permissionMode: "default",
      latestTotalTokens: 0,
    });
    await page.answer("listDaemonSessions", {
      sessions: [
        ...SESSIONS,
        { sessionId: "s-restored", sessionCwd: "/old/repo" },
      ],
    });
    await page.answer("getSessionInfo", {
      sessionId: "s-restored",
      permissionMode: "default",
    });
    // 恢复出来的这条已经是**活会话**：首屏那套读的是它，而不是原来的 s-new。
    const pulls = page.socket.framesFor("getMessages");
    expect(pulls[pulls.length - 1].sessionId).toBe("s-restored");
    await page.answer("getMessages", { messages: [] });
    await page.answer("listPendingPermissions", { requests: [] });
    await flush();

    expect(
      page.posted.find(
        (message) => message.command === "resumeDiskSessionResult",
      ),
    ).toMatchObject({ requestId: "rd-1", sessionId: "s-restored" });
  });

  test("a missing workdir reads as that, not as the raw rpc error", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "resumeDiskSession",
      requestId: "rd-2",
      sessionId: "disk-gone",
      workdir: "/gone/repo",
    });
    await flush();

    await page.refuse(
      "initialize",
      "ENOENT: no such file or directory, open '/gone/repo/.wave/x.jsonl'",
    );

    // 手机上没有终端、也没有 toast：宿主的 ENOENT 必须翻成用户看得懂的那句
    // （spec 场景 5，与桌面端先探测目录后切换是同一句话）。
    expect(lastPosted(page)).toMatchObject({
      command: "resumeDiskSessionResult",
      requestId: "rd-2",
      error: "该会话的工作目录已不存在",
    });
  });

  test("remembers the picked directory when a session is created", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "newSessionCreate",
      workdir: "/new/repo",
      requestId: "mk-3",
    });
    await flush();
    await page.answer("initialize", {
      sessionId: "s-created",
      currentWorkdir: "/new/repo",
      permissionMode: "default",
      latestTotalTokens: 0,
    });
    await flush();

    const frame = page.socket.framesFor("rememberRecentWorkdir")[0];
    expect(frame).toMatchObject({ params: { workdir: "/new/repo" } });
    expect(frame.sessionId).toBeUndefined();
  });

  test("creating a session points the page's own view at the new one", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "newSessionCreate",
      workdir: "/new/repo",
      requestId: "mk-1",
    });
    await flush();

    const init = page.socket.framesFor("initialize")[0];
    expect(init).toMatchObject({ params: { workdir: "/new/repo" } });
    expect(init.sessionId).toBeUndefined();
    // The page never asked for a worktree, so the machine sees exactly the
    // picked shape — nothing else rides along.
    expect(Object.keys(init.params as object)).toEqual(["workdir"]);

    await page.answer("initialize", {
      sessionId: "s-created",
      currentWorkdir: "/new/repo",
      permissionMode: "default",
      latestTotalTokens: 0,
    });

    // The re-pull's first read is the registry, and it must already know the
    // new session — on a live machine it does, because `initialize` resolves
    // after the session is registered. `chooseSession` keeps the id it was
    // handed only while the registry confirms it.
    await page.answer("listDaemonSessions", {
      sessions: [
        ...SESSIONS,
        { sessionId: "s-created", sessionCwd: "/new/repo" },
      ],
    });
    // The snapshot chain reads in order: registry → getSessionInfo →
    // getMessages, so the session info answer must land before the pull.
    await page.answer("getSessionInfo", {
      sessionId: "s-created",
      permissionMode: "default",
    });

    // The machine built the session in its registry; this side re-points its
    // own view and lets the cold-start path fill it in — the computer moves
    // for nobody.
    const pulls = page.socket.framesFor("getMessages");
    const pull = pulls[pulls.length - 1];
    expect(pull.sessionId).toBe("s-created");
    expect(pull.params).toEqual({ limit: PAGE_LIMIT });
    await page.answer("getMessages", { messages: [] });
    await page.answer("listPendingPermissions", { requests: [] });
    await flush();

    expect(
      page.posted.find((message) => message.command === "newSessionCreated"),
    ).toMatchObject({
      requestId: "mk-1",
      sessionId: "s-created",
      currentWorkdir: "/new/repo",
      worktreeName: undefined,
    });
  });

  test("a worktree creation is the desktop's two-step, pointed at the worktree", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "newSessionCreate",
      workdir: "/repo",
      useWorktree: true,
      baseBranch: "main",
      name: "warm-bear",
      requestId: "mk-2",
    });
    await flush();

    const worktreeFrame = page.socket.framesFor("createWorktree")[0];
    expect(worktreeFrame).toMatchObject({
      params: { workdir: "/repo", baseBranch: "main", name: "warm-bear" },
    });
    expect(worktreeFrame.sessionId).toBeUndefined();

    await page.answer("createWorktree", {
      name: "warm-bear",
      path: "/repo/.wave/worktrees/warm-bear",
      branch: "warm-bear",
      repoRoot: "/repo",
    });
    await flush();

    const init = page.socket.framesFor("initialize")[0];
    expect(init.params).toMatchObject({
      workdir: "/repo/.wave/worktrees/warm-bear",
    });

    await page.answer("initialize", {
      sessionId: "s-wt",
      currentWorkdir: "/repo/.wave/worktrees/warm-bear",
      permissionMode: "default",
      latestTotalTokens: 0,
    });
    // The registry confirms the new session before the switch's pull continues.
    await page.answer("listDaemonSessions", {
      sessions: [
        ...SESSIONS,
        {
          sessionId: "s-wt",
          sessionCwd: "/repo/.wave/worktrees/warm-bear",
        },
      ],
    });
    await page.answer("getSessionInfo", {
      sessionId: "s-wt",
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [] });
    await page.answer("listPendingPermissions", { requests: [] });
    await flush();

    expect(
      page.posted.find((message) => message.command === "newSessionCreated"),
    ).toMatchObject({
      requestId: "mk-2",
      sessionId: "s-wt",
      worktreeName: "warm-bear",
    });
  });

  test("a refused creation leaves the page where it was, with the reason said", async () => {
    const { page } = await openPage();
    const pulls = page.requests("getMessages");

    page.api.postMessage({
      command: "newSessionCreate",
      workdir: "/nope",
      requestId: "mk-3",
    });
    await flush();
    await page.refuse("initialize", "目录不存在或不可读：/nope");

    expect(lastPosted(page)).toEqual({
      command: "newSessionCreateFailed",
      requestId: "mk-3",
      error: "目录不存在或不可读：/nope",
    });
    // The view still belongs to the session it was on: a failed create must
    // not strand the page on an empty list.
    expect(page.requests("getMessages")).toBe(pulls);
  });
});

/**
 * 会话列表的行级动作（spec remote/remote-web.md「手机端的会话列表与删除」）：删除
 * 与删除前的 worktree 计数。
 *
 * 两条都**按信封 `sessionId` 指向被操作的那一行**，而不是页面当前看着的那条——列表
 * 上能点的是每一条会话，删除 / 查改动跟「我正在读哪条」无关。协议上不放行裸
 * `removeWorktree` / `getWorktreeChanges`：手机能指名的只能是它列出来的会话，路径由
 * 电脑侧自己从会话的 `createdWorkdir` 推导。
 */
describe("remote page session list actions", () => {
  /** The session-list facts the registry read already carries (no extra RPC). */
  test("rides the registry read for 后台任务 and worktree membership", async () => {
    const { page } = await openPage();

    // 同一份 `listDaemonSessions` 回复里的两个字段：`hasRunningBackgroundWork` 是
    // 「前台空了但还在干活」、`worktree` 是「这条会话建在工作树里」。都不新增读路径。
    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", {
      sessions: [
        {
          sessionId: "s-old",
          sessionCwd: "/tmp/other",
          hasRunningBackgroundWork: true,
        },
        {
          sessionId: "s-new",
          sessionCwd: "/repo",
          worktree: {
            path: "/repo/.wave/worktrees/feat",
            branch: "wave/feat",
            repoRoot: "/repo",
            hookBased: false,
          },
        },
      ],
    });
    await page.answer("getSessionInfo", { permissionMode: "default" });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });

    expect(lastPosted(page)).toMatchObject({
      command: "setInitialState",
      sessionStatus: {
        waiting: [],
        running: [],
        background: ["s-old"],
        worktrees: ["s-new"],
      },
    });
    // 同一份读里的 `worktree.repoRoot` 也随会话下发：新建会话弹窗的「最近目录」
    // 按 `repoRoot ?? workdir` 归并，所以 worktree 会话在那里只出现它的仓库根，
    // 而 `workdir` 仍是那条会话真实的 cwd（`@` 文件提及拼路径靠它）。
    expect(lastPosted(page)).toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({
          id: "s-new",
          workdir: "/repo",
          repoRoot: "/repo",
        }),
      ]),
    });
  });

  test("re-reads the registry when the list page opens", async () => {
    const { page } = await openPage();

    // 打开「会话」列表 ⇒ 页面要求对齐一拍（spec 场景 15）。列表数据平时只随快照
    // 下发，而一条「新建完又发了第一条消息」的会话在页面手里那份副本里还没有
    // `firstMessage`，于是那一行一直叫「新对话」。
    page.api.postMessage({ command: "refreshSessionList" });
    await flush();

    await page.answer("listDaemonSessions", {
      sessions: [
        {
          sessionId: "s-old",
          sessionCwd: "/tmp/other",
          firstMessage: "帮我看下登录页",
        },
      ],
    });

    // 重读的结果原样交给列表：标题材料（`firstMessage`）与状态标记一起到。
    expect(page.posted).toContainEqual(
      expect.objectContaining({
        command: "updateSessions",
        sessions: [
          expect.objectContaining({
            id: "s-old",
            firstMessage: "帮我看下登录页",
          }),
        ],
      }),
    );
    expect(lastPosted(page)).toMatchObject({
      command: "updateSessionStatus",
      waiting: [],
      running: [],
      background: [],
      worktrees: [],
    });
    // 打开列表只对齐列表本身：不重拉消息、不换绑会话。
    expect(page.requests("getMessages")).toBe(1);
  });

  test("keeps the list on screen when the re-read fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { page } = await openPage();

    page.api.postMessage({ command: "refreshSessionList" });
    await flush();
    await page.refuse("listDaemonSessions", "boom");

    // 静默：旧列表还在，页面不因为「刷新失败」挂一条红条——那一页还能切、能删。
    expect(
      page.posted.filter((message) => message.command === "updateSessions"),
    ).toHaveLength(0);
    expect(statusClose()).toBeNull();
    // 但失败本身要留痕（排障时这是唯一的线索），所以只记一条 warn。
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("会话列表刷新失败：boom"),
    );
    warn.mockRestore();
  });

  test("forwards a delete as destroy against that row, then re-reads the list", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-old",
      removeWorktree: false,
      requestId: "del-1",
    });
    await flush();

    const [frame] = page.socket.framesFor("destroy");
    // 信封 sessionId 指向被删的那条（不是页面当前那条），参数只有一个可选开关。
    expect(frame).toMatchObject({
      method: "destroy",
      sessionId: "s-old",
      params: { removeWorktree: false },
    });

    // 先重读列表，再回执：页面拿到「已删除」时列表已经是删完的那份。
    await page.answer("destroy", { worktreeRemoved: false });
    await page.answer("listDaemonSessions", {
      sessions: [SESSIONS[1]],
    });

    const commands = page.posted.map((message) => message.command);
    expect(commands).toContain("updateSessions");
    expect(
      page.posted
        .filter((message) => message.command === "updateSessions")
        .pop(),
    ).toMatchObject({ sessions: [expect.objectContaining({ id: "s-new" })] });
    expect(lastPosted(page)).toMatchObject({
      command: "sessionDeleted",
      requestId: "del-1",
      sessionId: "s-old",
      ok: true,
      worktreeRemoved: false,
    });
    // 删的不是当前这条：视图不动（不重拉消息、不换绑）。
    expect(page.requests("getMessages")).toBe(1);
  });

  test("carries removeWorktree when the row was a worktree session", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-new",
      removeWorktree: true,
      requestId: "del-2",
    });
    await flush();

    expect(page.socket.framesFor("destroy")[0]).toMatchObject({
      sessionId: "s-new",
      params: { removeWorktree: true },
    });
  });

  test("passes the pending worktree removal through so the page can say it is still running", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-new",
      removeWorktree: true,
      requestId: "del-pending",
    });
    await flush();
    // 电脑侧不等目录删完就回执（Windows 上那是分钟级）；页面必须看到这件事，
    // 否则只能把它读成「工作树没删掉」。
    await page.answer("destroy", {
      worktreeRemoved: false,
      worktreeRemoval: "pending",
    });
    await page.answer("listDaemonSessions", { sessions: [SESSIONS[0]] });

    expect(lastPosted(page)).toMatchObject({
      command: "sessionDeleted",
      requestId: "del-pending",
      ok: true,
      worktreeRemoval: "pending",
    });
  });

  test("reads an older computer's reply without worktreeRemoval as none", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-new",
      removeWorktree: true,
      requestId: "del-legacy",
    });
    await flush();
    await page.answer("destroy", { worktreeRemoved: false });
    await page.answer("listDaemonSessions", { sessions: [SESSIONS[0]] });

    expect(lastPosted(page)).toMatchObject({
      command: "sessionDeleted",
      requestId: "del-legacy",
      worktreeRemoval: "none",
    });
  });

  test("re-picks a live session after the current one is deleted, without navigating the page", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-new",
      removeWorktree: true,
      requestId: "del-3",
    });
    await flush();
    await page.answer("destroy", { worktreeRemoved: true });
    await page.answer("listDaemonSessions", { sessions: [SESSIONS[0]] });
    // 删掉的那条是当前这条：重挑一条活的并把视图重画（否则每次读都落到
    // Session not found），但**页面仍停在列表上**——不替用户跳进去。
    await page.answer("listDaemonSessions", { sessions: [SESSIONS[0]] });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    await page.answer("getWorkflowRuns", { runs: [] });

    expect(
      page.posted.filter((message) => message.command === "sessionDeleted"),
    ).toContainEqual(expect.objectContaining({ requestId: "del-3", ok: true }));
    expect(
      page.posted
        .filter((message) => message.command === "setInitialState")
        .pop(),
    ).toMatchObject({ session: expect.objectContaining({ id: "s-old" }) });
  });

  test("empties the page quietly when the last conversation is deleted", async () => {
    const { page } = await openPage();

    // 先删掉不是当前的那条，再删当前这条：机器上一条会话都不剩。
    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-old",
      requestId: "del-5",
    });
    await flush();
    await page.answer("destroy", { worktreeRemoved: false });
    await page.answer("listDaemonSessions", { sessions: [SESSIONS[1]] });

    const readsBefore = page.requests("getMessages");
    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-new",
      requestId: "del-6",
    });
    await flush();
    await page.answer("destroy", { worktreeRemoved: false });
    // 删完后的重读（`deleteSession` 自己那次）与重挑快照的读（`pickSession`）。
    await page.answer("listDaemonSessions", { sessions: [] });
    await page.answer("listDaemonSessions", { sessions: [] });

    // 没有会话可读时不能再去问 `getMessages`：机器会以「Session ID is required」
    // 拒掉，红色横幅就压在「电脑侧还没有正在跑的对话。」上面，看上去像删除出错。
    expect(page.requests("getMessages")).toBe(readsBefore);

    await page.answer("listPendingPermissions", { requests: [] });
    // 读文案里的那段文本，不读整行：这一行还带着动作与关闭（`×`）。
    expect(document.getElementById("remote-status-text")?.textContent).toBe(
      "电脑侧还没有正在跑的对话。",
    );
    // 视图仍要重画成空的那一份（消息清空、当前会话为空）。
    expect(
      page.posted
        .filter((message) => message.command === "setInitialState")
        .pop(),
    ).toMatchObject({ messages: [], currentSession: undefined });
  });

  test("says so when the machine refuses the delete", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "deleteSession",
      sessionId: "s-old",
      requestId: "del-4",
    });
    await flush();
    await page.refuse("destroy", "Session not found");

    expect(lastPosted(page)).toMatchObject({
      command: "sessionDeleted",
      requestId: "del-4",
      sessionId: "s-old",
      ok: false,
      error: "Session not found",
    });
  });

  test("reads a worktree's changes for the row, not a path the page names", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "getSessionWorktreeChanges",
      sessionId: "s-new",
      requestId: "wt-1",
    });
    await flush();

    const [frame] = page.socket.framesFor("getSessionWorktreeChanges");
    expect(frame).toMatchObject({
      method: "getSessionWorktreeChanges",
      sessionId: "s-new",
    });
    // 页面报不出路径：参数只有信封上的那条会话。
    expect(frame.params).toEqual({});

    await page.answer("getSessionWorktreeChanges", { files: 2, commits: 1 });
    expect(lastPosted(page)).toMatchObject({
      command: "sessionWorktreeChanges",
      requestId: "wt-1",
      sessionId: "s-new",
      changes: { files: 2, commits: 1 },
    });
  });

  test("a worktree it cannot inspect comes back as unknown, never as clean", async () => {
    const { page } = await openPage();

    page.api.postMessage({
      command: "getSessionWorktreeChanges",
      sessionId: "s-new",
      requestId: "wt-2",
    });
    await flush();
    await page.answer("getSessionWorktreeChanges", null);

    // `null` = 读不到：页面据此降级成泛警告，不许当成「没有改动」而静默删。
    expect(lastPosted(page)).toMatchObject({
      command: "sessionWorktreeChanges",
      requestId: "wt-2",
      changes: null,
    });
  });
});

describe("remote page shim — 上翻取更早", () => {
  /**
   * spec `remote/remote-web.md`「手机上往上翻更早的消息」+ `ui/message-rendering-system.md`
   * 「首屏一页，上翻按需取更早」：协议本身与其余三端一模一样（`loadEarlierMessages` →
   * 宿主读一页 → `earlierMessages`），这一侧多出来的一步是**影子列表要接住取回的页**
   * ——整表重发（`resync`）发的是这份影子列表，不接住就等于一次结构变化把用户翻出来
   * 的历史冲掉。
   */
  const EARLIER = { id: "m0", role: "assistant", blocks: [] };
  const NEXT = { id: "m2", role: "assistant", blocks: [] };

  function lastOf(page: { posted: Frame[] }, command: string) {
    const found = page.posted.filter((message) => message.command === command);
    return found[found.length - 1];
  }

  /** 首屏那一页说「还有更早」的页面。 */
  function openWithEarlier() {
    return openPage(
      "?host=h-1",
      "default",
      {},
      {
        messages: [SEED],
        hasMore: true,
      },
    );
  }

  test("首屏那次读的 hasMore 随快照下发，缺省就是翻不动", async () => {
    const { page } = await openWithEarlier();
    expect(lastOf(page, "setInitialState")).toMatchObject({ hasEarlier: true });

    // 老机器（或极端回包）不带 hasMore：开关保持关闭。降级方向是「翻不动」，
    // 绝不出现空白页，也绝不猜着要一页（场景 10）。
    const { page: old } = await openPage();
    expect(lastOf(old, "setInitialState")).toMatchObject({ hasEarlier: false });
  });

  test("滚到顶要一页：锚点是已加载的第一条，回来的一页接进影子列表", async () => {
    const { page } = await openWithEarlier();
    const sent = page.requests("getMessages");

    page.api.postMessage({
      command: "loadEarlierMessages",
      before: "m1",
      requestId: "earlier-1",
    });
    await flush();

    // 与其余三端同一条窗口参数：`before` 是当前已加载的第一条，一页 100 条。
    const ask =
      page.socket.framesFor("getMessages")[page.requests("getMessages") - 1];
    expect(page.requests("getMessages")).toBe(sent + 1);
    expect(ask.params).toEqual({ before: "m1", limit: PAGE_LIMIT });

    await page.answer("getMessages", {
      messages: [EARLIER],
      hasMore: true,
    });
    expect(lastOf(page, "earlierMessages")).toMatchObject({
      requestId: "earlier-1",
      messages: [{ id: "m0" }],
      hasMore: true,
    });

    // 结构变化只发无内容的信号，页面用 `since` 补差后**整表**下发——那份表必须
    // 已经包含翻出来的 m0，否则用户翻过的历史会被冲掉（场景 8）。
    page.socket.receive({
      method: "messagesChange",
      params: {},
      sessionId: "s-new",
    });
    await flush();
    const delta = await page.answer("getMessages", { messages: [NEXT] });
    expect(delta.params).toMatchObject({ since: "m1" });
    expect(lastOf(page, "updateMessages")).toMatchObject({
      messages: [{ id: "m0" }, { id: "m1" }, { id: "m2" }],
      hasEarlier: true,
    });
  });

  test("回包说没有更早：开关关上，后续整表重发也不再打开", async () => {
    const { page } = await openWithEarlier();

    page.api.postMessage({
      command: "loadEarlierMessages",
      before: "m1",
      requestId: "earlier-1",
    });
    await flush();
    await page.answer("getMessages", { messages: [EARLIER], hasMore: false });

    expect(lastOf(page, "earlierMessages")).toMatchObject({
      requestId: "earlier-1",
      messages: [{ id: "m0" }],
      hasMore: false,
    });

    page.socket.receive({
      method: "messagesChange",
      params: {},
      sessionId: "s-new",
    });
    await flush();
    await page.answer("getMessages", { messages: [] });
    expect(lastOf(page, "updateMessages")).toMatchObject({
      messages: [{ id: "m0" }, { id: "m1" }],
      hasEarlier: false,
    });
  });

  test("要不到一页就回空页并收手，不新增页内提示", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { page } = await openWithEarlier();
    const banner = document.getElementById("remote-status")?.textContent ?? "";

    page.api.postMessage({
      command: "loadEarlierMessages",
      before: "m1",
      requestId: "earlier-2",
    });
    await flush();
    // 机器侧对「连一条都装不进单帧预算」的答案是 `-32603`，链路断开也是这一类。
    await page.refuse(
      "getMessages",
      "getMessages: the answer is larger than the remote channel's frame budget",
    );

    expect(lastOf(page, "earlierMessages")).toMatchObject({
      requestId: "earlier-2",
      messages: [],
      hasMore: false,
    });
    // 与其余三端「失败回空页、停止再要」同形：不弹条、不动已渲染内容。
    expect(document.getElementById("remote-status")?.textContent ?? "").toBe(
      banner,
    );
    // 影子列表原样，下一次整表重发仍是首屏那一页。
    page.socket.receive({
      method: "messagesChange",
      params: {},
      sessionId: "s-new",
    });
    await flush();
    await page.answer("getMessages", { messages: [] });
    expect(lastOf(page, "updateMessages")).toMatchObject({
      messages: [{ id: "m1" }],
      hasEarlier: true,
    });
    // 失败只留在日志里（不进页面），但仍要看得到它失败过。
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("上翻取更早失败"),
    );
    warn.mockRestore();
  });

  test("锚点没了就说 anchorLost，不要当成「到底」", async () => {
    const { page } = await openWithEarlier();

    page.api.postMessage({
      command: "loadEarlierMessages",
      before: "gone",
      requestId: "earlier-3",
    });
    await flush();
    await page.answer("getMessages", {
      messages: [],
      hasMore: false,
      anchorLost: true,
    });

    expect(lastOf(page, "earlierMessages")).toMatchObject({
      requestId: "earlier-3",
      messages: [],
      hasMore: false,
      anchorLost: true,
    });
    // 开关与影子列表都不动：判错「到底」这段历史就再也翻不出来（场景 7）。
    page.socket.receive({
      method: "messagesChange",
      params: {},
      sessionId: "s-new",
    });
    await flush();
    await page.answer("getMessages", { messages: [] });
    expect(lastOf(page, "updateMessages")).toMatchObject({
      messages: [{ id: "m1" }],
      hasEarlier: true,
    });
  });

  test("切会话丢掉回看深度，在飞的那一页也不能接进新会话", async () => {
    const { page } = await openWithEarlier();

    page.api.postMessage({
      command: "loadEarlierMessages",
      before: "m1",
      requestId: "earlier-4",
    });
    await flush();

    // 用户在那一页回来之前切走了。
    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-old",
      permissionMode: "default",
    });
    // 新会话的首屏：一页、没有更早（场景 9：深度不跨会话累积）。那条上翻请求还挂在
    // 最前面没答，所以这里按「最新一条」答，而不是按 `answer` 的「最早一条」。
    const pulls = page.socket.framesFor("getMessages");
    const pull = pulls[pulls.length - 1];
    answerOn(page.socket, "getMessages", {
      messages: [{ id: "old-1", role: "user", blocks: [] }],
    });
    await flush();
    await page.answer("listPendingPermissions", { requests: [] });
    await page.answer("getWorkflowRuns", { runs: [] });
    expect(pull?.params).toEqual({ limit: PAGE_LIMIT });
    expect(lastOf(page, "setInitialState")).toMatchObject({
      messages: [{ id: "old-1" }],
      hasEarlier: false,
    });

    // 迟到的那一页（最前面那条没答的请求）：回一个空页让页面的「正在加载」收起来，
    // 绝不上屏。
    await page.answer("getMessages", { messages: [EARLIER], hasMore: true });
    expect(lastOf(page, "earlierMessages")).toMatchObject({
      requestId: "earlier-4",
      messages: [],
      hasMore: false,
    });
  });
});

describe("remote page shim — 聚焦视图的默认档位", () => {
  function lastOf(page: { posted: Frame[] }, command: string) {
    const found = page.posted.filter((message) => message.command === command);
    return found[found.length - 1];
  }

  /** 走到快照那一步，但把 `getViewMode` 的答复留给用例自己给。 */
  async function openUpToTheViewModeRead() {
    const page = startPage("?host=h-1");
    // 这一组要看的就是这一次读本身，所以不吃默认答复（紧凑转录那一颗照旧自动答，
    // 它在这几条用例里不是被观察的对象，不答就会把整份快照卡住）。
    page.socket.autoAnswer = { getCompactTranscript: false };
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    return page;
  }

  // 默认档位是**机器级**偏好（`settings.json` 顶层 `viewMode`，见
  // `core/agent-config.md` 边界说明）：它随快照下发，与看哪条会话无关。
  test("快照带上这台机器的默认档位：一进来就是聚焦视图", async () => {
    const page = await openUpToTheViewModeRead();
    await page.answer("getViewMode", "focus");

    expect(lastOf(page, "setInitialState")).toMatchObject({
      command: "setInitialState",
      viewMode: "focus",
    });
  });

  // 老机器（这个读之前的那版 daemon）没有这个方法。它回 `-32601` 时页面只能当
  // 「没设过」，绝不能因此把整份快照丢掉——那会让手机上什么都不显示。
  test("老机器没有这个方法时，快照照发，档位按「没设过」处理", async () => {
    const page = await openUpToTheViewModeRead();
    await page.refuse("getViewMode", "Method not found", -32601);

    const snapshot = lastOf(page, "setInitialState");
    expect(snapshot).toBeDefined();
    expect(snapshot?.viewMode).toBeUndefined();
  });

  // 换会话时先发出去的那份快照是 shim 自己拼的（不是 `getViewMode` 的回包，见
  // `switchSession`）。它漏掉 `viewMode` 时页面只能把「没带」当成 `"default"` ——
  // 手机上切一次会话，聚焦视图就静默退回普通模式。
  test("换会话那份乐观快照沿用已经读到的档位", async () => {
    const page = await openUpToTheViewModeRead();
    await page.answer("getViewMode", "focus");
    expect(lastOf(page, "setInitialState")).toMatchObject({
      viewMode: "focus",
    });

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();

    expect(lastOf(page, "setInitialState")).toMatchObject({
      isRestoring: true,
      viewMode: "focus",
    });
  });
});

describe("remote page shim — 紧凑转录的实验开关", () => {
  function lastCompactOf(page: { posted: Frame[] }, command: string) {
    const found = page.posted.filter((message) => message.command === command);
    return found[found.length - 1];
  }

  /** 走到快照那一步，但把 `getCompactTranscript` 的答复留给用例自己给。 */
  async function openUpToTheCompactRead() {
    const page = startPage("?host=h-1");
    // 这一组要看的就是这一次读本身，所以不吃默认答复（viewMode 那一颗照旧自动答）。
    page.socket.autoAnswer = { getViewMode: "default" };
    await flush();
    page.api.postMessage({ command: "webviewReady" });
    await flush();
    await page.answer("listDaemonSessions", { sessions: SESSIONS });
    await page.answer("getSessionInfo", {
      sessionId: "s-new",
      permissionMode: "default",
    });
    await page.answer("getMessages", { messages: [SEED] });
    await page.answer("listPendingPermissions", { requests: [] });
    return page;
  }

  // 开关开着（会话进程的 env 里有 WAVE_EXPERIMENTAL_COMPACT_TRANSCRIPT）时，值随
  // 快照下发给页面：它决定消息区去不去 timeline 圆点、四类重工具折没折叠。
  test("开关打开时快照带上这一档", async () => {
    const page = await openUpToTheCompactRead();
    await page.answer("getCompactTranscript", true);

    expect(lastCompactOf(page, "setInitialState")).toMatchObject({
      command: "setInitialState",
      compactTranscript: true,
    });
  });

  // 老机器没有这个方法：回 `-32601` 只能当「开关没开」（原样渲染），绝不能因为
  // 这一次读失败把整份快照丢掉 —— 那会让手机上什么都不显示。
  test("老机器没有这个方法时，快照照发，档位按「关」处理", async () => {
    const page = await openUpToTheCompactRead();
    await page.refuse("getCompactTranscript", "Method not found", -32601);

    const snapshot = lastCompactOf(page, "setInitialState");
    expect(snapshot).toBeDefined();
    expect(snapshot?.compactTranscript).toBeUndefined();
  });

  // 换会话那份乐观快照不走这次读（见 `switchSession`）：漏掉这一条字段，页面就会
  // 把「没带」当成「关」—— 手机上切一次会话，折叠状态就静默恢复原样。
  test("换会话那份乐观快照沿用已经读到的值", async () => {
    const page = await openUpToTheCompactRead();
    await page.answer("getCompactTranscript", true);
    expect(lastCompactOf(page, "setInitialState")).toMatchObject({
      compactTranscript: true,
    });

    page.api.postMessage({ command: "restoreSession", sessionId: "s-old" });
    await flush();

    expect(lastCompactOf(page, "setInitialState")).toMatchObject({
      isRestoring: true,
      compactTranscript: true,
    });
  });
});
