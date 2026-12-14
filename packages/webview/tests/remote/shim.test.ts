import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * The phone page's shim is browser JS with no imports and no build step — it
 * ships verbatim beside the webview bundle — so it is run here the way the
 * browser runs it: evaluated against a hand-made window. The decisions under
 * test are navigations (`location.replace`), which jsdom will not perform
 * ("Not implemented: navigation") and expose no way to observe, so this file
 * owns the host surface instead. Everything the shim touches is listed by
 * `hostGlobals` below — a new global in the shim shows up as a ReferenceError.
 * `fetch` is one of them: the renewal request goes to the enterprise, so the
 * stub below is the enterprise answering (or not).
 */

const SHIM = fs.readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../remote/shim.js"),
  "utf-8",
);

/** Written by the shim before it navigates; see `hopToLogin`. */
const HOP_KEY = "wave_remote_login_hop";
const ENTERPRISE_URL = "https://codechat.example.com/remote/?host=host-1";
const LOGIN_PREFIX = "/login?redirect=";
/** The one navigation every unusable-credential path ends with. */
const LOGIN_HOP = `${LOGIN_PREFIX}${encodeURIComponent("/remote/?host=host-1")}`;
/** 远控页一页的条数（`remote/shim.js` 的 `CONFIG.firstPageLimit` 默认值）。 */
const PAGE_LIMIT = 60;

class FakeSocket {
  url: string;
  sent: string[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  /** Feed the shim one frame the way the relay would. */
  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

class FakeMessageEvent {
  data: unknown;

  constructor(_type: string, init: { data: unknown }) {
    this.data = init.data;
  }
}

/**
 * The shim paints with plain DOM calls (status banner, machine picker), so the
 * fake elements only need what it touches: text (a *computed* one — the banner
 * rebuilds by clearing `textContent` and appending a span, and the tests read
 * the concatenation the way a real node reports it), children, attributes, and
 * click handlers.
 */
class FakeElement {
  id = "";
  type = "";
  /** Tags the banner's action buttons, so tests can tell them from text. */
  onclick: (() => void) | null = null;
  /** A real button's `disabled`: the row's 删除 sets it for an online machine. */
  disabled = false;
  removed = false;
  private ownText = "";
  private attributes = new Map<string, string>();
  children: FakeElement[] = [];

  get textContent(): string {
    return (
      this.ownText + this.children.map((child) => child.textContent).join("")
    );
  }

  set textContent(value: string) {
    // A real node clears its children here; the shim leans on that to rebuild
    // the banner between statuses.
    this.ownText = value;
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  /** The shim styles everything inline, so the tone is a style attribute. */
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  remove(): void {
    // A real node takes its subtree with it, and the shim's dialogs are one
    // (the picker's list is nested inside its overlay).
    this.removed = true;
    for (const child of this.children) child.remove();
  }
}

/** What the enterprise's refresh endpoint answers, or that it cannot be reached. */
interface RefreshPlan {
  status?: number;
  body?: unknown;
}

class FakeResponse {
  ok: boolean;
  status: number;
  private payload: unknown;

  constructor(status: number, payload: unknown) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.payload = payload;
  }

  async json(): Promise<unknown> {
    return this.payload;
  }
}

interface Harness {
  /** Every navigation the shim attempted, in order. */
  navigations: string[];
  /** The relay socket, once the page decided it had something to say. */
  socket(): FakeSocket;
  sockets: FakeSocket[];
  /** The status banner's text, or empty when there is none. */
  banner(): string;
  session: Map<string, string>;
  /** What the enterprise has in localStorage — the page's credential store. */
  local: Map<string, string>;
  /** The renewal requests the page sent, in order. */
  fetches: {
    url: string;
    init: {
      body?: string;
      method?: string;
      headers?: Record<string, string>;
    };
  }[];
  /** Addresses written by `history.replaceState` (the picker's URL writes). */
  replaced: string[];
  /** A page-shell element by id, whole-tree — the machine picker and its list live there. */
  element(id: string): FakeElement | null;
  /**
   * The status banner's action buttons. There are none (2026-10-29): the line
   * carries its sentence and the close, so anything here is a regression.
   */
  bannerButtons(): { label: string; click: () => void }[];
  /** The banner's close (×), or null when the line is not on screen. */
  bannerClose(): { click: () => void } | null;
  /**
   * The status line's inline styles — the line itself and its close. This
   * harness has no layout, so the device tier's sizes can only be read back as
   * the attributes the shim painted them with.
   */
  bannerStyles(): { line: string; close: string };
  /** Every timer the shim armed (backoff retries and RPC timeouts alike). */
  timers: { delay: number; cleared: boolean; run(): void }[];
  /** Fire the pending backoff timers by hand; RPC timeouts stay put. */
  runRetryTimers(): void;
  warns: string[];
  /** An attribute the shim set on <html> (the page's CSS hooks live there). */
  htmlAttribute(name: string): string | null;
  /** Host → page: the messages the shim dispatched at the webview. */
  posted: unknown[];
  /** Page → host: what the mounted webview's `postMessage` would send. */
  post(message: Record<string, unknown>): void;
  /** The requests the shim put on the wire, parsed, auth frame excluded. */
  requests(): {
    id: number;
    method: string;
    params: Record<string, unknown>;
    /** Present only when the shim knew which conversation to ask about. */
    sessionId?: string;
  }[];
  /** Answer the request the shim sent most recently, the way the host does. */
  reply(result: unknown): void;
  /**
   * Answer by method instead of by recency — for a `Promise.all` fan-out, where
   * the newest request is not the one under test.
   */
  replyTo(method: string, result: unknown): void;
  /** The error half of the same envelope (`code` defaults to the internal one). */
  replyWithError(message: string, code?: number): void;
}

function loadShim(options: {
  url?: string;
  token?: string;
  /** The refresh token the enterprise would have left behind, if any. */
  refreshToken?: string;
  /** `expiresAt` relative to now; omitted entirely when not given. */
  expiresInMs?: number;
  /** Anything else the enterprise may have stored (e.g. `user`). */
  stored?: Record<string, string>;
  /** How the enterprise's refresh endpoint answers, or "network". */
  refresh?: RefreshPlan | "network";
  /** How the relay's machine-list endpoint answers, or "network". */
  hosts?: RefreshPlan | "network";
  /**
   * How revoking one machine answers (`DELETE /api/relay/hosts/:id`), or
   * "network". 204 when not given. A list is consumed one call at a time, the
   * last entry repeating — a case that needs 「401, then fine」 lists two.
   */
  hostDelete?: RefreshPlan | "network" | (RefreshPlan | "network")[];
  /** localStorage throws on every access — private mode. */
  storageBroken?: boolean;
  /** Pretend a login round-trip just happened. */
  hoppedAt?: number;
  /**
   * The main pointer is a finger (`pointer: coarse` / `hover: none`). Left out
   * the fake window has no `matchMedia` at all, which the shim reads as 「a
   * mouse」 — the design-sheet density.
   */
  touch?: boolean;
}): Harness {
  const location = new URL(options.url ?? ENTERPRISE_URL);
  const navigations: string[] = [];
  const warns: string[] = [];
  const sockets: FakeSocket[] = [];
  const posted: unknown[] = [];
  const fetches: Harness["fetches"] = [];
  const replaced: string[] = [];
  const timers: Harness["timers"] = [];
  let banner: FakeElement | null = null;
  const bodyChildren: FakeElement[] = [];

  const local = new Map<string, string>();
  if (options.token) local.set("token", options.token);
  if (options.refreshToken) local.set("refreshToken", options.refreshToken);
  if (options.expiresInMs !== undefined)
    local.set("expiresAt", String(Date.now() + options.expiresInMs));
  for (const key of Object.keys(options.stored ?? {}))
    local.set(key, (options.stored as Record<string, string>)[key] as string);

  const session = new Map<string, string>();
  if (options.hoppedAt) session.set(HOP_KEY, String(options.hoppedAt));

  const storage = (data: Map<string, string>, broken: boolean) => ({
    getItem(key: string): string | null {
      if (broken) throw new Error("storage is not available");
      return data.has(key) ? (data.get(key) as string) : null;
    },
    setItem(key: string, value: string): void {
      if (broken) throw new Error("storage is not available");
      data.set(key, value);
    },
    removeItem(key: string): void {
      data.delete(key);
    },
  });

  /** `getElementById`, whole-tree: a removed node takes its subtree with it. */
  const findById = (nodes: FakeElement[], id: string): FakeElement | null => {
    for (const node of nodes) {
      if (node.removed) continue;
      if (node.id === id) return node;
      const nested = findById(node.children, id);
      if (nested) return nested;
    }
    return null;
  };

  /**
   * The one browser surface the push half reads. This file's cases are about the
   * login hop and the banner, so the page here has no service worker and no push
   * manager: `pushEnvironment` has to read that as "this browser cannot", not
   * crash. (The subscription flow itself is driven in `shimPush.test.ts`, which
   * owns the Notification / PushManager / ServiceWorkerContainer stubs.)
   */
  const navigator = {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  };

  const window = {
    location: {
      href: location.toString(),
      protocol: location.protocol,
      hostname: location.hostname,
      pathname: location.pathname,
      search: location.search,
      replace: (url: string) => {
        navigations.push(url);
      },
    },
    // The picker writes its choice back into the address; the stub records the
    // URL and keeps the location the shim reads in step with it.
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        replaced.push(url);
        const next = new URL(url, location.toString());
        location.href = next.toString();
        location.search = next.search;
        window.location.href = next.toString();
        window.location.search = next.search;
      },
    },
    localStorage: storage(local, options.storageBroken ?? false),
    sessionStorage: storage(session, false),
    // A real `window.navigator === navigator`; the push half reads both ways
    // (`window.navigator.standalone` for the iOS home-screen check).
    navigator,
    // Host → page traffic lands here and nowhere else: the page's `message`
    // listener belongs to the webview app, not the shim, so recording what the
    // shim dispatches *is* observing what the page would receive. (The shim does
    // register resume listeners of its own — hence the stub below — but those
    // never carry host frames.)
    dispatchEvent: (event: { data: unknown }) => {
      posted.push(event.data);
      return true;
    },
    // `pageshow`. The sibling `shimSessions.test.ts` drives the resume path
    // through jsdom's real event target; nothing here fires either event, and
    // the shim only needs the registration itself to succeed.
    addEventListener: () => {},
    // The phone tier's judgement (spec 场景 16 / 27). Only installed when a case
    // asks for a finger: without it the shim sees no media-query surface, which
    // it reads as a mouse — exactly what the other cases here assume.
    ...(options.touch
      ? {
          matchMedia: (query: string) => ({
            matches: query === "(pointer: coarse)" || query === "(hover: none)",
          }),
        }
      : {}),
    // Installed by the shim itself, the way a real host installs it — hence the
    // placeholder rather than an implementation.
    acquireVsCodeApi: null as unknown as () => {
      postMessage(message: Record<string, unknown>): void;
    },
  };

  const document = {
    // The shim marks the page for its own CSS by setting an attribute on <html>;
    // recorded the way a browser would answer `getAttribute`.
    documentElement: (() => {
      const attributes = new Map<string, string>();
      return {
        setAttribute: (name: string, value: string) => {
          attributes.set(name, value);
        },
        getAttribute: (name: string) => attributes.get(name) ?? null,
      };
    })(),
    querySelector: () => null,
    // `visibilitychange`. See the note on the window stub: registered, never
    // fired here.
    addEventListener: () => {},
    createElement: (): FakeElement => new FakeElement(),
    // Whole-tree, the way a browser does it: the machine picker's list is nested
    // one level below the overlay the shim appends to the body.
    getElementById: (id: string): FakeElement | null =>
      findById(bodyChildren, id),
    body: {
      // The status line goes in as the body's **first child** — it is a line in
      // the page flow, above the app, so the header below it keeps every pixel.
      // The machine picker mounts by appending. Both land in one list so
      // `getElementById` keeps seeing the whole tree.
      get firstChild(): FakeElement | null {
        return bodyChildren.find((node) => !node.removed) ?? null;
      },
      insertBefore: (element: FakeElement, reference: FakeElement | null) => {
        const index = reference ? bodyChildren.indexOf(reference) : -1;
        if (index < 0) bodyChildren.push(element);
        else bodyChildren.splice(index, 0, element);
        // The status banner is the element the shim names as such. The machine
        // picker is appended here too, and `banner()` has to keep reading the
        // status one while it is.
        if (element.id === "remote-status") banner = element;
        return element;
      },
      appendChild: (element: FakeElement) => {
        bodyChildren.push(element);
        if (element.id === "remote-status") banner = element;
      },
    },
  };

  /**
   * The revoke plans, one per call — 「stale, then fine」 needs two. The last one
   * repeats, so a steady state only has to be said once.
   */
  const revokePlans: (RefreshPlan | "network")[] = Array.isArray(
    options.hostDelete,
  )
    ? options.hostDelete
    : [options.hostDelete ?? { status: 204 }];
  let revokeCalls = 0;

  const hostGlobals = {
    window,
    document,
    navigator,
    // The shim logs the failure with the error as a second argument, the way
    // the console would render it; both halves belong in the line.
    console: {
      warn: (...args: unknown[]) => warns.push(args.map(String).join(" ")),
    },
    URL,
    URLSearchParams,
    WebSocket: class extends FakeSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
    MessageEvent: FakeMessageEvent,
    // The enterprise's refresh endpoint, standing in for the one host surface
    // the page reaches outside its own origin. "network" is the request never
    // getting an answer at all, which must read the same as a refusal here.
    // The machine list rides the same stub under its own plan.
    fetch: (url: string, init: Harness["fetches"][number]["init"]) => {
      fetches.push({ url, init });
      // Revoking one machine rides the same list endpoint, one segment down.
      if (url.startsWith("/api/relay/hosts/")) {
        const plan =
          revokePlans[Math.min(revokeCalls++, revokePlans.length - 1)];
        if (plan === "network") return Promise.reject(new Error("网络不可用"));
        return Promise.resolve(
          new FakeResponse(plan?.status ?? 204, plan?.body ?? {}),
        );
      }
      if (url === "/api/relay/hosts") {
        const plan = options.hosts ?? { status: 200, body: { hosts: [] } };
        if (plan === "network") return Promise.reject(new Error("网络不可用"));
        return Promise.resolve(
          new FakeResponse(plan.status ?? 200, plan.body ?? {}),
        );
      }
      const plan = options.refresh ?? { status: 200, body: {} };
      if (plan === "network") return Promise.reject(new Error("网络不可用"));
      return Promise.resolve(
        new FakeResponse(plan.status ?? 200, plan.body ?? {}),
      );
    },
    // Timers are recorded, never fired on their own: the RPC timeouts (20s /
    // 5min) firing would keep rejecting promises after a test moved on. The
    // backoff tests drive the recorded retries by hand (`runRetryTimers`).
    setTimeout: (fn: () => void, delay: number) => {
      const timer = {
        delay,
        cleared: false,
        // One-shot: a fired timer must not fire again when a later
        // `runRetryTimers` sweeps the list.
        run: () => {
          timer.cleared = true;
          fn();
        },
      };
      timers.push(timer);
      return timers.length;
    },
    clearTimeout: (id: number) => {
      const timer = timers[id - 1];
      if (timer) timer.cleared = true;
    },
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(SHIM, hostGlobals, { filename: "shim.js" });

  const socketOf = () => {
    const socket = sockets[sockets.length - 1];
    if (!socket) throw new Error("the page never opened a relay socket");
    return socket;
  };

  const parsed = () => socketOf().sent.map((frame) => JSON.parse(frame));

  /** The newest request on the wire — the one a reply has to answer. */
  const lastRequest = () => {
    const frames = parsed().filter((frame) => frame.id !== undefined);
    const last = frames[frames.length - 1];
    if (!last) throw new Error("the shim has not asked the host anything");
    return last;
  };

  const answer = (method: string, params: unknown) => {
    socketOf().receive({ id: lastRequest().id, method, params });
  };

  return {
    navigations,
    sockets,
    socket: socketOf,
    banner: () => (banner && !banner.removed ? banner.textContent : ""),
    bannerButtons: () =>
      (banner && !banner.removed ? banner.children : [])
        // The close is the line's only button; anything else would be an action
        // button, and the line no longer has any (`bannerClose()` drives it).
        .filter(
          (child) =>
            child.onclick && child.getAttribute("aria-label") !== "关闭",
        )
        .map((child) => ({
          label: child.textContent,
          click: () => child.onclick?.(),
        })),
    bannerClose: () => {
      const close = (banner && !banner.removed ? banner.children : []).find(
        (child) => child.getAttribute("aria-label") === "关闭",
      );
      return close ? { click: () => close.onclick?.() } : null;
    },
    bannerStyles: () => {
      const children = banner && !banner.removed ? banner.children : [];
      const style = (element?: FakeElement) =>
        element?.getAttribute("style") ?? "";
      return {
        line: style(banner ?? undefined),
        close: style(
          children.find((child) => child.getAttribute("aria-label") === "关闭"),
        ),
      };
    },
    element: (id) => document.getElementById(id),
    replaced,
    timers,
    runRetryTimers: () => {
      for (const timer of [...timers]) {
        // 20s is the RPC timeout — not a retry step; the backoff walks 2s → 4s →
        // … → the 30s cap. (Turn-length methods arm no timer at all.)
        if (!timer.cleared && timer.delay <= 30000 && timer.delay !== 20000)
          timer.run();
      }
    },
    session,
    local,
    fetches,
    warns,
    htmlAttribute: (name) => document.documentElement.getAttribute(name),
    posted,
    post: (message) => {
      window.acquireVsCodeApi().postMessage(message);
    },
    requests: () => parsed().filter((frame) => frame.id !== undefined),
    reply: (result) => {
      answer("result", { result });
    },
    replyTo: (method, result) => {
      const frame = parsed().find(
        (candidate) =>
          candidate.id !== undefined && candidate.method === method,
      );
      if (!frame) throw new Error(`the shim never asked for ${method}`);
      socketOf().receive({
        id: frame.id,
        method: "result",
        params: { result },
      });
    },
    replyWithError: (message, code = -32603) => {
      answer("error", { code, message });
    },
  };
}

describe("remote page shim — this page is the browser host", () => {
  it("marks <html> for the Web-page-only viewport rules", () => {
    // No credential here either: the mark belongs to the page, not to a
    // successful connection, and it is set before chat.js runs (index.html loads
    // this file first) so the first paint already has it. The shared CSS hangs
    // the phone-only viewport rules (visible height + safe-area insets) on it —
    // the other four hosts embed in a window that IS the screen, so those rules
    // must not reach them.
    const page = loadShim({});

    expect(page.htmlAttribute("data-remote-page")).toBe("1");
  });
});

describe("remote page shim — logging in", () => {
  it("hops to the enterprise login page and asks to come back to this address", async () => {
    const page = loadShim({});
    await flush();

    expect(page.navigations).toEqual([LOGIN_HOP]);
    // Nothing to say to the relay without a credential, so no socket at all.
    expect(page.sockets).toEqual([]);
    // The marker is what stops a second automatic hop before the user is back.
    expect(page.session.get(HOP_KEY)).toBeTruthy();
  });

  it("stays on the local debug page — there is no login page to reach", async () => {
    const page = loadShim({ url: "http://localhost:5173/remote/?host=host-1" });
    await flush();

    expect(page.navigations).toEqual([]);
    expect(page.banner()).toContain("请先在企业端登录");
  });

  it("hops at most once per window, so a login that fixes nothing cannot ping-pong", async () => {
    const page = loadShim({ hoppedAt: Date.now() });
    await flush();

    expect(page.navigations).toEqual([]);
    expect(page.banner()).toContain("请先在企业端登录");
  });

  it("does not hop when browser storage is unusable — the login page could not store a token either", async () => {
    const page = loadShim({
      storageBroken: true,
      refreshToken: "rt-1",
      refresh: {
        body: {
          token: "fresh-jwt",
          refreshToken: "rt-2",
          expiresInSeconds: 3600,
        },
      },
    });
    await flush();

    expect(page.navigations).toEqual([]);
    // Nor is a renewal attempted: storage that cannot be read cannot be written
    // back either, so the request would buy nothing.
    expect(page.fetches).toEqual([]);
    expect(page.banner()).toContain("请先在企业端登录");
  });

  it("hops when the relay rejects the stored token as invalid", async () => {
    const page = loadShim({ token: "stale-jwt" });
    const socket = page.socket();
    socket.readyState = 1;

    socket.onopen?.();
    expect(JSON.parse(socket.sent[0])).toMatchObject({
      type: "auth",
      credential: { type: "sso", token: "stale-jwt" },
    });

    socket.receive({ type: "auth_error", error: "invalid_token" });
    await flush();

    expect(page.navigations).toEqual([LOGIN_HOP]);
    // No refresh token stored, so there was nothing to renew with: the request
    // that would have been pointless is never made.
    expect(page.fetches).toEqual([]);
    // An invalid token is the login page's business, not a permanent error to
    // park on screen.
    expect(page.banner()).toBe("");
  });

  it("keeps the on-page reason for relay refusals a login cannot fix", () => {
    const page = loadShim({ token: "jwt" });
    const socket = page.socket();

    socket.onopen?.();
    socket.receive({ type: "auth_error", error: "unknown_host" });

    expect(page.navigations).toEqual([]);
    expect(page.banner()).toContain("没有登记过这个通道");
  });
});

describe("remote page shim — renewing an expired login", () => {
  /** What the enterprise answers a renewal with: the login response's shape. */
  const FRESH = {
    token: "fresh-jwt",
    refreshToken: "rt-2",
    expiresInSeconds: 3600,
    user: { id: "u1", email: "new@example.com" },
  };

  it("renews a token that aged out instead of sending the user to log in", async () => {
    const page = loadShim({
      token: "stale-jwt",
      expiresInMs: -1000,
      refreshToken: "rt-1",
      refresh: { body: FRESH },
    });
    await flush();

    // The whole point: an hour-old token costs one invisible request, and the
    // page stays exactly where it is.
    expect(page.navigations).toEqual([]);
    expect(page.fetches).toHaveLength(1);
    expect(page.fetches[0]?.url).toBe("/api/auth/refresh");
    expect(JSON.parse(page.fetches[0]?.init.body ?? "")).toEqual({
      refreshToken: "rt-1",
    });

    const socket = page.socket();
    socket.onopen?.();
    expect(JSON.parse(socket.sent[0])).toMatchObject({
      type: "auth",
      credential: { type: "sso", token: "fresh-jwt" },
    });

    // Written back the way the enterprise's own SPA writes it, so the next load
    // starts from the new pair instead of renewing the same stale one.
    expect(page.local.get("token")).toBe("fresh-jwt");
    expect(page.local.get("refreshToken")).toBe("rt-2");
    expect(Number(page.local.get("expiresAt"))).toBeGreaterThan(Date.now());
    expect(JSON.parse(page.local.get("user") ?? "")).toEqual(FRESH.user);
  });

  it("renews when the token is gone but the refresh token is still there", async () => {
    const page = loadShim({ refreshToken: "rt-1", refresh: { body: FRESH } });
    await flush();

    expect(page.navigations).toEqual([]);
    expect(page.fetches).toHaveLength(1);
    page.socket().onopen?.();
    expect(JSON.parse(page.socket().sent[0])).toMatchObject({
      credential: { type: "sso", token: "fresh-jwt" },
    });
  });

  it("spends no request on a token that is still good", async () => {
    const page = loadShim({
      token: "jwt",
      expiresInMs: 3600_000,
      refreshToken: "rt-1",
    });
    await flush();

    expect(page.fetches).toEqual([]);
    expect(page.navigations).toEqual([]);
    page.socket().onopen?.();
    expect(JSON.parse(page.socket().sent[0])).toMatchObject({
      credential: { type: "sso", token: "jwt" },
    });
  });

  it("treats a token with no stored expiry as usable, and lets the handshake judge it", async () => {
    const page = loadShim({ token: "jwt", refreshToken: "rt-1" });
    await flush();

    expect(page.fetches).toEqual([]);
    expect(page.socket().url).toContain("/v1/hosts/ws/host-1/subscribe");
  });

  it("falls back to the login page when the renewal is refused", async () => {
    const page = loadShim({
      token: "stale-jwt",
      expiresInMs: -1000,
      refreshToken: "rt-1",
      refresh: { status: 401 },
    });
    await flush();

    expect(page.navigations).toEqual([LOGIN_HOP]);
    expect(page.sockets).toEqual([]);
    expect(page.banner()).toBe("");
  });

  it("treats a renewal that never got an answer the same as a refusal", async () => {
    const page = loadShim({
      token: "stale-jwt",
      expiresInMs: -1000,
      refreshToken: "rt-1",
      refresh: "network",
    });
    await flush();

    expect(page.navigations).toEqual([LOGIN_HOP]);
    // Nothing was written: a network blip must not cost the user the refresh
    // token that is still valid.
    expect(page.local.get("token")).toBe("stale-jwt");
    expect(page.local.get("refreshToken")).toBe("rt-1");
  });

  it("keeps every stored credential when the answer is not a session", async () => {
    const page = loadShim({
      stored: {
        token: "stale-jwt",
        refreshToken: "rt-1",
        expiresAt: String(Date.now() - 1000),
        user: '{"id":"u1","email":"old@example.com"}',
      },
      refresh: { body: { refreshToken: "rt-2", expiresInSeconds: 3600 } },
    });
    await flush();

    expect(page.navigations).toEqual([LOGIN_HOP]);
    // The response carried no token, so it is not a session and half of it is
    // worth nothing: the old credentials stay exactly as they were.
    expect(page.local.get("token")).toBe("stale-jwt");
    expect(page.local.get("refreshToken")).toBe("rt-1");
    expect(Number(page.local.get("expiresAt"))).toBeLessThan(Date.now());
    expect(page.local.get("user")).toBe(
      '{"id":"u1","email":"old@example.com"}',
    );
  });

  it("writes only the fields the answer carried, keeping the rest as they were", async () => {
    const page = loadShim({
      token: "stale-jwt",
      refreshToken: "rt-1",
      expiresInMs: -1000,
      refresh: { body: { token: "fresh-jwt" } },
    });
    await flush();

    // The renewal itself worked: no navigation, and the handshake carries the
    // new token.
    expect(page.navigations).toEqual([]);
    page.socket().onopen?.();
    expect(JSON.parse(page.socket().sent[0])).toMatchObject({
      type: "auth",
      credential: { type: "sso", token: "fresh-jwt" },
    });

    expect(page.local.get("token")).toBe("fresh-jwt");
    // The keys the answer never mentioned keep what they had. Writing them
    // unconditionally would put the literal "undefined" where the refresh token
    // was — throwing away one that may still be valid, and leaving a page that
    // fails every renewal from then on.
    expect(page.local.get("refreshToken")).toBe("rt-1");
    expect(page.local.get("expiresAt")).not.toBe("NaN");
    expect(Number(page.local.get("expiresAt"))).toBeLessThan(Date.now());
  });

  it("renews once and re-handshakes when the relay refuses the token", async () => {
    const page = loadShim({
      token: "stale-jwt",
      refreshToken: "rt-1",
      refresh: { body: FRESH },
    });
    const first = page.socket();
    first.onopen?.();
    first.receive({ type: "auth_error", error: "invalid_token" });
    await flush();

    expect(page.navigations).toEqual([]);
    expect(page.fetches).toHaveLength(1);
    const second = page.socket();
    expect(second).not.toBe(first);
    second.onopen?.();
    expect(JSON.parse(second.sent[0])).toMatchObject({
      type: "auth",
      credential: { type: "sso", token: "fresh-jwt" },
    });

    // The abandoned connection still dies — the relay closes a refused
    // handshake — and its death must not narrate over the live one.
    first.onclose?.({ code: 4003 });
    expect(page.banner()).toBe("");
  });

  it("hops when the renewal after a refusal comes back empty", async () => {
    const page = loadShim({
      token: "stale-jwt",
      refreshToken: "rt-1",
      refresh: { status: 401 },
    });
    const socket = page.socket();
    socket.onopen?.();
    socket.receive({ type: "auth_error", error: "invalid_token" });
    await flush();

    expect(page.navigations).toEqual([LOGIN_HOP]);
  });

  it("makes at most one renewal attempt, so a refusal cannot ping-pong with the login page", async () => {
    const page = loadShim({
      token: "stale-jwt",
      refreshToken: "rt-1",
      refresh: { status: 401 },
    });
    const socket = page.socket();
    socket.onopen?.();
    socket.receive({ type: "auth_error", error: "invalid_token" });
    await flush();

    expect(page.fetches).toHaveLength(1);
    expect(page.navigations).toHaveLength(1);

    // A second refusal — the user came back from a login that fixed nothing, or
    // the relay is simply repeating itself — earns no second request. That is
    // exactly the loop the single attempt exists to prevent.
    socket.receive({ type: "auth_error", error: "invalid_token" });
    await flush();

    expect(page.fetches).toHaveLength(1);
    expect(page.navigations).toHaveLength(1);
    expect(page.banner()).toContain("登录态无效或已过期");
  });

  it("shares one request between two refusals that arrive together", async () => {
    const page = loadShim({
      token: "stale-jwt",
      refreshToken: "rt-1",
      refresh: { body: FRESH },
    });
    const socket = page.socket();
    socket.onopen?.();
    socket.receive({ type: "auth_error", error: "invalid_token" });
    socket.receive({ type: "auth_error", error: "invalid_token" });
    await flush();

    // Two questions, one answer: the second refusal rides the request already in
    // flight rather than rotating the refresh token out from under it.
    expect(page.fetches).toHaveLength(1);
    expect(page.navigations).toEqual([]);
  });
});

/**
 * Let the shim's promise chain (request → then → post) run out. A macrotask is
 * the boundary: the vm context shares this realm's microtask queue, and the
 * shim's own `setTimeout` is stubbed out.
 */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Handshake + first screen, the state every RPC test starts from. */
async function openPage(): Promise<Harness> {
  const page = loadShim({ token: "jwt" });
  const socket = page.socket();
  socket.onopen?.();
  socket.receive({ type: "auth_ok" });
  page.post({ command: "webviewReady" });
  await flush();
  // The live-session registry's own field names (`sessionId` /
  // `sessionCwd`), which the page maps onto what the shared list renders.
  page.reply({
    sessions: [{ sessionId: "s1", sessionCwd: "/tmp", customTitle: "会话一" }],
  });
  await flush();
  // The snapshot path's own session-state read (`getSessionInfo`, scenario 26):
  // the page asks before it pulls messages, and the machine answers for the
  // session in the envelope.
  //
  // The three reads that follow the registry go out together (a switch must cost
  // two round trips, not four), so the newest frame on the wire is not the one
  // being answered here: reply by method.
  page.replyTo("getSessionInfo", {
    sessionId: "s1",
    permissionMode: "default",
  });
  await flush();
  page.replyTo("getMessages", { messages: [{ id: "m10" }, { id: "m11" }] });
  await flush();
  page.replyTo("listPendingPermissions", { requests: [] });
  await flush();
  // 默认视图档位是快照里第四个并行读（机器级偏好，与看哪条会话无关）。
  page.replyTo("getViewMode", "verbose");
  await flush();
  return page;
}

describe("remote page shim — talking to the host", () => {
  it("reads a reply as the host's JSON-RPC envelope, not a bare result", async () => {
    const page = await openPage();

    expect(page.requests().map((frame) => frame.method)).toEqual([
      "listDaemonSessions",
      "getSessionInfo",
      "getMessages",
      "listPendingPermissions",
      // 默认视图档位（settings.json 顶层 viewMode）跟着快照一起读，四个读并行。
      "getViewMode",
      // 工作流运行是「读」出来的（没有变化推送源），排在快照之后发出。
      "getWorkflowRuns",
    ]);
    expect(
      page.requests().find((frame) => frame.method === "getMessages")?.params,
    ).toEqual({ limit: PAGE_LIMIT });
    // The whole point: `params.result` is what reached the page. Reading
    // `frame.result` left every reply `undefined`, so this object arrived with
    // no sessions and no messages — the page then showed "电脑侧还没有正在跑的
    // 会话。" on a machine that had sessions, and nothing it asked for ever
    // worked.
    expect(page.posted).toEqual([
      expect.objectContaining({
        command: "setInitialState",
        messages: [{ id: "m10" }, { id: "m11" }],
        sessions: [expect.objectContaining({ id: "s1", workdir: "/tmp" })],
        session: expect.objectContaining({ id: "s1" }),
        isAuthenticated: true,
      }),
    ]);
    expect(page.banner()).toBe("");
  });

  it("rejects the error half of the envelope instead of resolving it", async () => {
    const page = loadShim({ token: "jwt" });
    const socket = page.socket();
    socket.onopen?.();
    socket.receive({ type: "auth_ok" });

    page.post({ command: "webviewReady" });
    await flush();
    page.replyWithError(
      "listDaemonSessions: the answer is larger than the frame budget",
    );
    await flush();

    // A refusal has to surface as a refusal: with the reply misread as an empty
    // success the page shows an empty picker instead of the reason.
    expect(page.banner()).toContain("读不到电脑侧的会话列表");
    expect(page.banner()).toContain("frame budget");
  });

  it("sends an approval as a notification, never an id-carrying request", async () => {
    const page = await openPage();
    const askedBefore = page.requests().length;

    page.post({
      command: "confirmationResponse",
      confirmationId: "req-1",
      approved: true,
      decision: { behavior: "allow", message: JSON.stringify({ q: "other" }) },
    });
    await flush();

    // `permissionResponse` is a notification in this protocol — the IDE and
    // desktop hosts send it through `notify`, with no id, and the host side
    // answers an id-carrying one with "Method not found". Framing it as a
    // request is what made every approval on this page do nothing at all: the
    // machine kept waiting, and the approval reappeared on the next resync.
    const approvalFrames = page
      .socket()
      .sent.map((line) => JSON.parse(line))
      .filter((frame) => frame.method === "permissionResponse");
    expect(approvalFrames).toEqual([
      {
        method: "permissionResponse",
        params: {
          requestId: "req-1",
          decision: { behavior: "allow", message: '{"q":"other"}' },
        },
        sessionId: "s1",
      },
    ]);
    // 答案本身没当成请求发出去（没有 id ⇒ 不会等 20 s 回执、也不会把回包错误
    // 吞成一条手机看不见的警告）；唯一多出来的是答完之后那次
    // `listPendingPermissions` 重读，用来立刻撤掉会话列表上的「待确认」标记。
    expect(
      page.requests().filter((frame) => frame.method === "permissionResponse"),
    ).toEqual([]);
    expect(
      page
        .requests()
        .slice(askedBefore)
        .map((frame) => frame.method),
    ).toEqual(["listPendingPermissions"]);
    expect(page.warns).toEqual([]);
  });

  it("turns a bare yes/no into an allow/deny decision", async () => {
    const page = await openPage();

    page.post({
      command: "confirmationResponse",
      confirmationId: "req-1",
      approved: true,
    });
    page.post({
      command: "confirmationResponse",
      confirmationId: "req-2",
      approved: false,
    });
    await flush();

    const decisions = page
      .socket()
      .sent.map((line) => JSON.parse(line))
      .filter((frame) => frame.method === "permissionResponse")
      .map((frame) => frame.params);
    expect(decisions).toEqual([
      { requestId: "req-1", decision: { behavior: "allow" } },
      { requestId: "req-2", decision: { behavior: "deny" } },
    ]);
  });
});

describe("remote page shim — choosing a machine (the picker)", () => {
  const HOSTS = {
    status: 200,
    body: {
      hosts: [
        { id: "host-1", name: "工位机", platform: "darwin", online: true },
        { id: "host-2", name: "家里那台", platform: "win32", online: false },
      ],
    },
  };
  const BARE_URL = "https://codechat.example.com/remote/";

  /** Open the dialog the way the header chip does, over a live connection. */
  const openPicker = async (page: Harness) => {
    await flush();
    page.post({ command: "webviewReady" });
    await flush();
    page.post({ command: "openMachinePicker" });
    await flush();
  };

  /** The row's 删除, then the confirmation it puts in its own place. */
  const confirmDelete = (page: Harness, id: string) => {
    page.element(`remote-machine-delete-${id}`)?.onclick?.();
    page.element("remote-machine-delete-confirm")?.onclick?.();
  };

  it("a direct link with ?host= never asks for the machine list", async () => {
    const page = loadShim({ token: "jwt", hosts: HOSTS });
    await flush();

    expect(page.fetches.filter((f) => f.url === "/api/relay/hosts")).toEqual(
      [],
    );
    expect(page.socket().url).toContain("/v1/hosts/ws/host-1/subscribe");
  });

  it("without ?host=, the remembered machine connects and takes over the address", async () => {
    const page = loadShim({
      url: BARE_URL,
      token: "jwt",
      hosts: HOSTS,
      stored: { wave_remote_last_host: "host-2" },
    });
    await flush();

    // The list is read all the same: only it can say the remembered machine
    // still exists (an unbound channel would otherwise fail the handshake).
    expect(page.fetches.some((f) => f.url === "/api/relay/hosts")).toBe(true);
    expect(page.socket().url).toContain("host-2/subscribe");
    expect(page.replaced).toEqual([BARE_URL + "?host=host-2"]);
    expect(page.local.get("wave_remote_last_host")).toBe("host-2");
  });

  it("with nothing remembered, the list is shown and a pick writes the address", async () => {
    const page = loadShim({ url: BARE_URL, token: "jwt", hosts: HOSTS });
    await flush();

    const picker = page.element("remote-machine-picker");
    expect(picker).toBeTruthy();
    expect(picker?.textContent).toContain("工位机");
    expect(picker?.textContent).toContain("macOS");
    expect(picker?.textContent).toContain("离线");

    const row = page
      .element("remote-machine-list")
      ?.children.find(
        (child) => child.onclick && child.textContent.includes("家里那台"),
      );
    row?.onclick?.();
    await flush();

    expect(page.socket().url).toContain("host-2/subscribe");
    expect(page.replaced).toEqual([BARE_URL + "?host=host-2"]);
    expect(page.local.get("wave_remote_last_host")).toBe("host-2");
    // The overlay is gone — the machine took the stage.
    expect(page.element("remote-machine-picker")).toBeNull();
  });

  it("a remembered machine that is no longer listed falls back to the list", async () => {
    const page = loadShim({
      url: BARE_URL,
      token: "jwt",
      hosts: HOSTS,
      stored: { wave_remote_last_host: "host-9" },
    });
    await flush();

    expect(page.sockets).toEqual([]);
    expect(page.element("remote-machine-picker")).toBeTruthy();
  });

  it("an empty account is a state, not a blank screen", async () => {
    const page = loadShim({
      url: BARE_URL,
      token: "jwt",
      hosts: { status: 200, body: { hosts: [] } },
    });
    await flush();

    const picker = page.element("remote-machine-picker");
    expect(picker?.textContent).toContain("还没有开启远程控制的电脑");
    expect(picker?.textContent).toContain("wave remote-control on");
  });

  it("a list that will not come is a banner, not a blank screen", async () => {
    const page = loadShim({ url: BARE_URL, token: "jwt", hosts: "network" });
    await flush();

    expect(page.banner()).toContain("取不到机器列表");
    // 只有这一句和关闭键：这条线不再带动作按钮（2026-10-29）。
    expect(page.bannerButtons()).toEqual([]);
    expect(page.bannerClose()).toBeTruthy();
  });

  it("a 401 from the list renews once, then hops once renewal is spent", async () => {
    const page = loadShim({
      url: BARE_URL,
      token: "jwt",
      refreshToken: "rt-1",
      hosts: { status: 401, body: {} },
      refresh: { body: { token: "fresh-jwt" } },
    });
    await flush();

    // First 401 → renewal → the retry fetch → 401 again → renewal already
    // spent → the login page. The hop returns to this page's own address,
    // which here carries no ?host=.
    expect(
      page.fetches.filter((f) => f.url === "/api/relay/hosts"),
    ).toHaveLength(2);
    expect(page.navigations).toEqual([
      LOGIN_PREFIX + encodeURIComponent("/remote/"),
    ]);
  });

  it("the header chip shows the list over a live connection", async () => {
    const page = loadShim({ token: "jwt", hosts: HOSTS });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();

    page.post({ command: "openMachinePicker" });
    await flush();

    expect(page.element("remote-machine-picker")?.textContent).toContain(
      "工位机",
    );
    // The connection stays up: switching happens when one is chosen.
    expect(page.socket().readyState).toBe(1);
  });

  it("the header's read waits inside the dialog, not on the page banner", async () => {
    const page = loadShim({ token: "jwt", hosts: HOSTS });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();

    page.post({ command: "openMachinePicker" });
    // The answer is still out: the wait belongs to the dialog that asked for it.
    expect(page.element("remote-machine-picker")?.textContent).toContain(
      "正在读取机器列表",
    );
    expect(page.banner()).toBe("");

    await flush();
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "工位机",
    );
    expect(page.banner()).toBe("");
  });

  it("a list that will not come refuses inside the dialog, and its 重试 re-reads", async () => {
    const page = loadShim({ token: "jwt", hosts: "network" });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();

    page.post({ command: "openMachinePicker" });
    await flush();

    const list = page.element("remote-machine-list");
    expect(list?.textContent).toContain("取不到机器列表");
    expect(page.banner()).toBe("");

    const reads = () =>
      page.fetches.filter((fetch) => fetch.url === "/api/relay/hosts").length;
    const before = reads();
    list?.children.find((child) => child.onclick)?.onclick?.();
    await flush();

    expect(reads()).toBe(before + 1);
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "取不到机器列表",
    );
  });

  it("closing the dialog gives the reader their connection banner back", async () => {
    const page = loadShim({ token: "jwt", hosts: HOSTS });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();

    // The machine is gone: the banner waits out the outage in words.
    page.socket().onclose?.({ code: 4001 });
    const waiting = page.banner();
    expect(waiting).toContain("等待上线");

    // 「切换电脑」 is a standing menu entry (更多's first item), not a banner action.
    page.post({ command: "openMachinePicker" });
    await flush();
    expect(page.element("remote-machine-picker")).toBeTruthy();

    page.element("remote-machine-cancel")?.onclick?.();
    expect(page.element("remote-machine-picker")).toBeNull();
    // Every word of it survived the detour, and the line is still just words
    // plus its close.
    expect(page.banner()).toBe(waiting);
    expect(page.bannerButtons()).toEqual([]);
    expect(page.bannerClose()).toBeTruthy();
  });

  it("a cold start reads the list on a neutral banner, not the error one", async () => {
    const page = loadShim({ url: BARE_URL, token: "jwt", hosts: HOSTS });

    expect(page.banner()).toContain("正在读取机器列表");
    expect(page.element("remote-status")?.getAttribute("style")).toContain(
      "background:#333333",
    );

    await flush();
    // The dialog has the list now, so the line goes — and it takes nothing with
    // it that the banner would have to give back later.
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "工位机",
    );
    expect(page.banner()).toBe("");
  });

  it("an offline machine can be deleted: it asks in place, then the row goes", async () => {
    const page = loadShim({ token: "jwt", hosts: HOSTS });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();
    page.post({ command: "openMachinePicker" });
    await flush();

    page.element("remote-machine-delete-host-2")?.onclick?.();
    // The row asks itself — no second overlay, and 取消 restores it.
    expect(
      page.element("remote-machine-delete-question")?.textContent,
    ).toContain("家里那台");
    expect(
      page.element("remote-machine-delete-question")?.textContent,
    ).toContain("还会回到列表");
    page.element("remote-machine-delete-cancel")?.onclick?.();
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "家里那台",
    );

    page.element("remote-machine-delete-host-2")?.onclick?.();
    page.element("remote-machine-delete-confirm")?.onclick?.();
    await flush();

    const revokes = page.fetches.filter(
      (fetch) => fetch.url === "/api/relay/hosts/host-2",
    );
    expect(revokes).toHaveLength(1);
    expect(revokes[0]?.init.method).toBe("DELETE");
    // The same dialog, one row shorter — a delete is not a machine switch.
    expect(page.element("remote-machine-picker")).toBeTruthy();
    expect(page.element("remote-machine-list")?.textContent).not.toContain(
      "家里那台",
    );
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "工位机",
    );
  });

  it("a machine in use offers no delete, and the dialog says why", async () => {
    const page = loadShim({ token: "jwt", hosts: HOSTS });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();
    page.post({ command: "openMachinePicker" });
    await flush();

    const remove = page.element("remote-machine-delete-host-1");
    expect(remove?.disabled).toBe(true);
    // A disabled button says nothing on a phone, so the rule is in the subtitle.
    expect(page.element("remote-machine-picker")?.textContent).toContain(
      "正在使用的请先在那台机器上关闭远程控制",
    );

    remove?.onclick?.();
    await flush();
    expect(
      page.fetches.some((fetch) => fetch.url.startsWith("/api/relay/hosts/")),
    ).toBe(false);
  });

  it("deleting the machine the page is pinned to drops the pin and the address", async () => {
    const page = loadShim({
      url: "https://codechat.example.com/remote/?host=host-2",
      token: "jwt",
      hosts: HOSTS,
      stored: { wave_remote_last_host: "host-2" },
    });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();
    page.post({ command: "openMachinePicker" });
    await flush();

    page.element("remote-machine-delete-host-2")?.onclick?.();
    page.element("remote-machine-delete-confirm")?.onclick?.();
    await flush();

    // Keeping either handle would send the next cold start at a row the relay
    // no longer has (`unknown_host` → 4003).
    expect(page.replaced).toContain("https://codechat.example.com/remote/");
    expect(page.local.get("wave_remote_last_host")).toBe("");
    // The reader lands back on the list rather than on an error nobody can act on.
    expect(page.element("remote-machine-picker")).toBeTruthy();
  });

  it("a delete that fails stays in the dialog with a retry", async () => {
    const page = loadShim({
      token: "jwt",
      hosts: HOSTS,
      hostDelete: { status: 500, body: {} },
    });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();
    page.post({ command: "openMachinePicker" });
    await flush();

    page.element("remote-machine-delete-host-2")?.onclick?.();
    page.element("remote-machine-delete-confirm")?.onclick?.();
    await flush();

    const list = page.element("remote-machine-list");
    expect(list?.textContent).toContain("删不掉这台电脑");
    expect(list?.textContent).toContain("HTTP 500");
    // The page banner belongs to the connection, which nothing here touched.
    expect(page.banner()).toBe("");

    list?.children
      .find((child) => child.onclick && child.textContent === "重试")
      ?.onclick?.();
    await flush();
    expect(
      page.fetches.filter((fetch) => fetch.url === "/api/relay/hosts/host-2"),
    ).toHaveLength(2);
  });

  it("a delete with a stale session renews once and then takes the row", async () => {
    const page = loadShim({
      token: "jwt",
      refreshToken: "rt-1",
      hosts: HOSTS,
      hostDelete: [{ status: 401, body: {} }, { status: 204 }],
      refresh: { body: { token: "fresh-jwt" } },
    });
    await openPicker(page);

    confirmDelete(page, "host-2");
    await flush();

    // The same call twice under the same credential ladder the list uses — the
    // second one carrying the token the renewal just minted.
    const revokes = page.fetches.filter(
      (fetch) => fetch.url === "/api/relay/hosts/host-2",
    );
    expect(revokes.map((fetch) => fetch.init.headers?.Authorization)).toEqual([
      "Bearer jwt",
      "Bearer fresh-jwt",
    ]);
    expect(
      page.fetches.filter((fetch) => fetch.url === "/api/auth/refresh"),
    ).toHaveLength(1);
    // The session is fine now, so this is not a login problem: the row goes.
    expect(page.navigations).toEqual([]);
    expect(page.element("remote-machine-list")?.textContent).not.toContain(
      "家里那台",
    );
    expect(page.element("remote-machine-picker")).toBeTruthy();
  });

  it("a delete no renewal can fix ends on the login page, not on a dead 重试", async () => {
    const page = loadShim({
      token: "jwt",
      hosts: HOSTS,
      hostDelete: { status: 401, body: {} },
    });
    await openPicker(page);

    confirmDelete(page, "host-2");
    await flush();

    // Nothing to renew with, so the ladder spends its one attempt and hops.
    expect(page.navigations).toEqual([LOGIN_HOP]);
    // A refused credential is not a failed delete: no 重试 the reader cannot fix.
    expect(page.element("remote-machine-list")?.textContent).not.toContain(
      "删不掉",
    );
  });

  it("a 404 means the row is already gone: it leaves the way a 204 takes it", async () => {
    const page = loadShim({
      token: "jwt",
      hosts: HOSTS,
      hostDelete: { status: 404, body: {} },
    });
    await openPicker(page);

    confirmDelete(page, "host-2");
    await flush();

    const list = page.element("remote-machine-list");
    expect(list?.textContent).not.toContain("家里那台");
    // The relay has no such row and never will: a 重试 would answer 404 for ever.
    expect(list?.textContent).not.toContain("删不掉");
    expect(page.element("remote-machine-picker")).toBeTruthy();
  });

  it("deleting one machine leaves another machine's remembered choice alone", async () => {
    const page = loadShim({
      token: "jwt",
      hosts: HOSTS,
      stored: { wave_remote_last_host: "host-1" },
    });
    await openPicker(page);

    confirmDelete(page, "host-2");
    await flush();

    // Only the machine that went loses its handle (spec 场景 11).
    expect(page.local.get("wave_remote_last_host")).toBe("host-1");
    // The page stays pinned to host-1: no address rewrite, and the one row that
    // went is all that changed inside the dialog.
    expect(page.replaced).toEqual([]);
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "工位机",
    );
    expect(page.element("remote-machine-picker")).toBeTruthy();
  });

  it("a machine the relay does not report as offline is not deletable", async () => {
    const page = loadShim({
      url: BARE_URL,
      token: "jwt",
      hosts: {
        status: 200,
        body: {
          hosts: [{ id: "host-9", name: "没说状态的机器", platform: "linux" }],
        },
      },
    });
    await flush();

    // A payload that does not say is not evidence of offline (spec 场景 9 asks
    // for `online: false`): the wrong way to be wrong here kicks a live machine.
    expect(page.element("remote-machine-list")?.textContent).toContain(
      "没说状态的机器",
    );
    expect(page.element("remote-machine-delete-host-9")?.disabled).toBe(true);
    expect(
      page.fetches.some((fetch) => fetch.url.startsWith("/api/relay/hosts/")),
    ).toBe(false);
  });
});

describe("remote page shim — a machine switch resets the view", () => {
  const HOSTS = {
    status: 200,
    body: {
      hosts: [
        { id: "host-1", name: "工位机", platform: "darwin", online: true },
        { id: "host-2", name: "家里那台", platform: "win32", online: false },
      ],
    },
  };

  it("switching drops the old session pin and re-pulls on the new socket", async () => {
    const page = loadShim({
      url: ENTERPRISE_URL + "&session=s-old",
      token: "jwt",
      hosts: HOSTS,
    });
    await flush();
    page.post({ command: "webviewReady" });
    await flush();

    page.post({ command: "openMachinePicker" });
    await flush();
    const row = page
      .element("remote-machine-list")
      ?.children.find(
        (child) => child.onclick && child.textContent.includes("家里那台"),
      );
    row?.onclick?.();
    await flush();

    const next = page.socket();
    expect(next.url).toContain("host-2/subscribe");
    // The address lost the previous machine's session pin with it.
    expect(page.replaced[page.replaced.length - 1]).toBe(
      "https://codechat.example.com/remote/?host=host-2",
    );
    // The app is already mounted — no second `webviewReady` will come — so the
    // switch itself must produce the snapshot pull, on the new socket.
    next.readyState = 1;
    next.onopen?.();
    next.receive({ type: "auth_ok" });
    await flush();
    const methods = next.sent
      .map((frame) => JSON.parse(frame))
      .filter((frame) => frame.id !== undefined)
      .map((frame) => frame.method);
    expect(methods).toContain("listDaemonSessions");
  });
});

describe("remote page shim — healing after a disconnect", () => {
  async function connectedPage() {
    const page = loadShim({ token: "jwt" });
    await flush();
    const socket = page.socket();
    socket.readyState = 1;
    socket.onopen?.();
    socket.receive({ type: "auth_ok" });
    await flush();
    return { page, socket };
  }

  const pendingRetryDelay = (page: ReturnType<typeof loadShim>) => {
    const pending = page.timers.filter(
      // 20s is the RPC timeout — the only other timer this page arms (a
      // turn-length method arms none).
      (timer) =>
        !timer.cleared && timer.delay <= 30000 && timer.delay !== 20000,
    );
    return pending[pending.length - 1]?.delay ?? -1;
  };

  /**
   * 只跑指定延时的那一个定时器。`runRetryTimers` 会把整条退避链连同宽限期
   * （3s）一起点着，而宽限的故事恰恰是「谁先到」——所以这里得分开驱动。
   */
  const fireTimersOf = (page: ReturnType<typeof loadShim>, delay: number) => {
    for (const timer of [...page.timers]) {
      if (!timer.cleared && timer.delay === delay) timer.run();
    }
  };

  it("waits out a 4001 with an unbounded backoff — no retry budget to spend", async () => {
    const { page } = await connectedPage();

    for (let i = 0; i < 12; i++) {
      page.socket().onclose?.({ code: 4001 });
      expect(page.banner()).toContain("等待上线");
      page.runRetryTimers();
    }
    // Twelve attempts in, still trying — the old page gave up after five and
    // parked on 「已停止重试」 forever (a home-screen page never reloads).
    expect(page.sockets.length).toBeGreaterThan(6);
    expect(page.banner()).not.toContain("已停止重试");
  });

  it("一台离线的电脑不算「连上了」：轮次与退避都接着上一轮长", async () => {
    const { page } = await connectedPage();

    // 真实时序（spec remote/channel「握手与凭证」那一段）：手机这一侧的认证先
    // 通过（`auth_ok`），中继紧接着说「电脑已断开」（`peer_disconnected`），
    // 再以 4001 关掉。三次重试都是先 WS `open` 成功、再走完这条链 —— 把 `open`
    // 当成「连上了」，整段离线期间就永远停在「第 1 次」、退避永远 2 秒一拨：
    // 页面既不退让，也不告诉用户到底等了几轮（2026-11-14 报障「只能看到第一次
    // 重连」）。
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      const socket = page.socket();
      socket.readyState = 1;
      socket.onopen?.();
      socket.receive({ type: "auth_ok" });
      socket.receive({ type: "peer_disconnected" });
      socket.onclose?.({ code: 4001 });
      expect(page.banner()).toContain(`第 ${i + 1} 次`);
      delays.push(pendingRetryDelay(page));
      page.runRetryTimers();
    }
    expect(delays).toEqual([2000, 4000, 8000]);
  });

  it("points at the machine switcher in the 4001 line — the other machine may be the right one", async () => {
    const { page } = await connectedPage();

    page.socket().onclose?.({ code: 4001 });

    // 「等待上线」只描述这一条通道：多机器账号里，用户连错机器时它永远等不到。
    // 这条线上必须同时给出出口（spec「断线自愈」场景 1，2026-11-05 报障：
    // WSL 与 Windows 各登记一台同名机器，点错后只看到「等待上线」）。
    expect(page.banner()).toContain("等待上线");
    expect(page.banner()).toContain("切换电脑");
  });

  it("grows the backoff up to the cap, and a served channel starts it over", async () => {
    const { page } = await connectedPage();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      page.socket().onclose?.({ code: 4001 });
      delays.push(pendingRetryDelay(page));
      page.runRetryTimers();
    }
    expect(delays).toEqual([2000, 4000, 8000, 16000, 30000, 30000]);

    // 拨通并握手**不算**连上：电脑不在线时中继照样给这两步，然后一条 4001 把
    // 连接放掉（见「一台离线的电脑不算"连上了"」）。
    page.socket().readyState = 1;
    page.socket().onopen?.();
    page.socket().receive({ type: "auth_ok" });
    page.socket().onclose?.({ code: 4001 });
    expect(pendingRetryDelay(page)).toBe(30000);

    // 回来一帧业务帧才算：这一轮的退避从头开始。
    page.runRetryTimers();
    page.socket().readyState = 1;
    page.socket().onopen?.();
    page.socket().receive({ type: "auth_ok" });
    page.socket().receive({ id: 99, result: {} });
    page.socket().onclose?.({ code: 4001 });
    expect(pendingRetryDelay(page)).toBe(2000);
  });

  it("a transient drop that heals inside the grace window never paints a line", async () => {
    const { page } = await connectedPage();

    // 从别的 App 切回来：socket 的 close 是滞后到的，页面自己接得回来。
    page.socket().onclose?.({ code: 1006 });
    expect(page.banner()).toBe("");

    // 2 秒后重拨（宽限 3 秒还没到），握手成功。
    fireTimersOf(page, 2000);
    const next = page.socket();
    next.readyState = 1;
    next.onopen?.();
    next.receive({ type: "auth_ok" });
    await flush();

    // 宽限定时器随握手作废：不会迟到地把一条已经不存在的问题画上来。
    expect(
      page.timers.filter((timer) => !timer.cleared && timer.delay === 3000),
    ).toEqual([]);
    expect(page.banner()).toBe("");
  });

  it("a transient drop still down after the grace window paints neutral, and later retries update it at once", async () => {
    const { page } = await connectedPage();

    page.socket().onclose?.({ code: 1006 });
    expect(page.banner()).toBe("");

    // 宽限到了还没接回来：要说出来，但用中性色——它在自愈，不要人插手。
    fireTimersOf(page, 3000);
    expect(page.banner()).toContain("连接断开（1006）");
    expect(page.element("remote-status")?.getAttribute("style")).toContain(
      "background:#333333",
    );

    // 宽限只对这一轮断开计一次：下一次失败立刻更新计数，不再押 3 秒
    // （否则连续失败会把这条提示一直往后推）。
    fireTimersOf(page, 2000);
    page.socket().onclose?.({ code: 1006 });
    expect(page.banner()).toContain("第 2 次");
    expect(page.element("remote-status")?.getAttribute("style")).toContain(
      "background:#333333",
    );
  });

  it("a 4003 stops for good and keeps only its reason on screen", async () => {
    const { page } = await connectedPage();
    const before = page.sockets.length;

    page.socket().onclose?.({ code: 4003 });
    expect(page.banner()).toContain("未授权");
    // No retry, and no button offering one: the fix is on the machine side.
    expect(page.bannerButtons()).toEqual([]);
    page.runRetryTimers();
    expect(page.sockets.length).toBe(before);
  });

  it("a permanent auth_error parks with its reason and never retries", async () => {
    const { page } = await connectedPage();

    page.socket().receive({ type: "auth_error", error: "unknown_host" });
    await flush();
    // The relay follows the `auth_error` with the 4003 close.
    const before = page.sockets.length;
    page.socket().onclose?.({ code: 4003 });
    expect(page.banner()).toContain("没有登记过这个通道");
    expect(page.bannerButtons()).toEqual([]);
    page.runRetryTimers();
    expect(page.sockets.length).toBe(before);
  });

  it("the waiting banner is words and a close, nothing to press but ×", async () => {
    const { page } = await connectedPage();

    page.socket().onclose?.({ code: 4001 });
    expect(page.banner()).toContain("等待上线");
    expect(page.bannerButtons()).toEqual([]);
    expect(page.bannerClose()).toBeTruthy();

    // 「切换电脑」 lives in the 更多 menu and still opens the list.
    page.post({ command: "openMachinePicker" });
    await flush();
    expect(page.element("remote-machine-picker")).toBeTruthy();
  });
});

/**
 * 状态条在手指下的尺寸（spec「状态只在一条流内状态条上播报」场景 10）。
 *
 * 这一档只能在样式属性上断言：这个 harness 没有布局，量不出热区。真正的
 * 40×40 由 `e2e/remote-page-status-line.e2e.ts` 在真 Chromium 里量。
 */
describe("remote page shim — 状态条按输入能力分档", () => {
  /** 「等待上线」：一条只有文字和关闭键的横幅，正好把两处尺寸摆出来。 */
  async function waitingBanner(options: { touch?: boolean }) {
    const page = loadShim({ token: "jwt", ...options });
    await flush();
    const socket = page.socket();
    socket.readyState = 1;
    socket.onopen?.();
    socket.receive({ type: "auth_ok" });
    await flush();
    socket.onclose?.({ code: 4001 });
    expect(page.banner()).toContain("等待上线");
    return page;
  }

  it("手指下：关闭 40×40、字形 20，整条仍是一行 48", async () => {
    const page = await waitingBanner({ touch: true });
    const styles = page.bannerStyles();

    expect(styles.close).toContain("width:40px;height:40px;font-size:20px");
    // 条自身让出高度：4 + 40 + 4 = 48，不因为关闭键长高变成 56。
    expect(styles.line).toContain("padding:4px 12px");
    // 文案不跟着抬：13px 就是这一页手机档的「辅助信息」档（`remote-page.css`），
    // 抬到正文档的 15px 换不来可读性，只让一条三行文案高 18px。
    expect(styles.line).toContain("font:13px/1.5");
  });

  it("鼠标下：保持设计稿密度（32×32 / 13px）", async () => {
    const page = await waitingBanner({});
    const styles = page.bannerStyles();

    expect(styles.close).toContain("width:32px;height:32px");
    expect(styles.line).toContain("padding:8px 12px");
    expect(styles.line).toContain("font:13px/1.5");
  });

  it("关闭键的字号是显式声明，不是会被整条丢掉的 font 简写", async () => {
    // `font: 18px/1 inherit` 是无效 CSS（family 不能是 CSS-wide 关键字），
    // 声明被整条丢弃后按钮落到 UA 默认的 13.33px —— 那正是「图标太小」的
    // 一半原因（另一半是 32px 的热区）。
    const page = await waitingBanner({ touch: true });
    const close = page.bannerStyles().close;

    expect(close).toContain("font-family:inherit");
    expect(close).toContain("line-height:1");
    expect(close).not.toContain("font:18px/1 inherit");
  });
});

/**
 * 第二批解禁：页面能发出的那批宿主命令（spec remote/remote-web.md「页面能执行的
 * 那批宿主命令」）。
 *
 * 每条用例走的是同一条链路的中间段——页面 `post({command})` → shim 一个 case →
 * 中继上的一个 JSON-RPC 方法 → 回执折回一条 webview 命令。两头（页面按钮 / 宿主
 * 实现）各自有自己的用例，这里钉的是**中间这一段的接线**：方法名、入参、回执
 * 命令名与字段。这些名字写错一个，页面上就是「点了没反应」。
 */
describe("remote page shim — the second batch", () => {
  /** 页面视图里最近一条某命令的消息（回执按命令名认）。 */
  const lastPost = (page: Harness, command: string) =>
    [...page.posted]
      .reverse()
      .find(
        (message) => (message as { command?: string }).command === command,
      ) as Record<string, unknown> | undefined;

  const lastRequest = (page: Harness) => {
    const frames = page.requests();
    return frames[frames.length - 1];
  };

  it("rewind: the request carries the message id, the reply is what authorizes the cut", async () => {
    const page = await openPage();

    page.post({
      command: "rewindToMessage",
      messageId: "m10",
      requestId: "r1",
    });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "rewindToMessage",
      params: { messageId: "m10" },
    });

    page.reply({ inputContent: "上一条输入" });
    await flush();
    // 回执不携带消息列表：页面自己按 messageId 截断，`ok` 是唯一依据。
    // 但**被回滚那条消息的草稿**必须带回——页面没有宿主草稿通道，它是手机上
    // 「回滚后改一改再发」的唯一来源（commands/rewind-command.md 场景 9）。
    expect(lastPost(page, "rewindResult")).toMatchObject({
      requestId: "r1",
      messageId: "m10",
      ok: true,
      inputContent: "上一条输入",
    });
  });

  it("rewind: an old host that replies without a draft carries no draft field", async () => {
    const page = await openPage();

    page.post({
      command: "rewindToMessage",
      messageId: "m10",
      requestId: "r3",
    });
    await flush();
    // 老机器的回包没有 `inputContent`：回执里**不带**这个字段，页面据此保持
    // 输入框原样——写成空串会把用户正在敲的字清掉。
    page.reply({});
    await flush();

    const reply = lastPost(page, "rewindResult");
    expect(reply).toMatchObject({
      requestId: "r3",
      messageId: "m10",
      ok: true,
    });
    expect(reply).not.toHaveProperty("inputContent");
  });

  it("rewind: a refused rewind says so and does not cut the list", async () => {
    const page = await openPage();

    page.post({
      command: "rewindToMessage",
      messageId: "m10",
      requestId: "r2",
    });
    await flush();
    page.replyWithError("boom");
    await flush();

    expect(lastPost(page, "rewindResult")).toMatchObject({
      requestId: "r2",
      ok: false,
    });
    expect(page.banner()).toContain("回滚失败");
  });

  it("rewind: checkpoints arrive as the list the popup renders (and empty on failure)", async () => {
    const page = await openPage();

    page.post({ command: "listRewindCheckpoints" });
    await flush();
    expect(lastRequest(page).method).toBe("listRewindCheckpoints");
    page.reply({ checkpoints: [{ messageId: "m10", content: "改一下" }] });
    await flush();
    expect(lastPost(page, "rewindCheckpoints")).toMatchObject({
      checkpoints: [{ messageId: "m10", content: "改一下" }],
    });

    // 失败也回一次：页面的 loading 只在这条回包上落定，不回就一直转在
    // 「正在读取回滚点」上。
    page.post({ command: "listRewindCheckpoints" });
    await flush();
    page.replyWithError("boom");
    await flush();
    expect(lastPost(page, "rewindCheckpoints")).toMatchObject({
      checkpoints: [],
    });
  });

  it("fork: branches at that message, then repaints from the new conversation", async () => {
    const page = await openPage();
    const asked = page.requests().length;

    page.post({ command: "forkSession", messageId: "a1", requestId: "f1" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "branchSession",
      params: { upToMessageId: "a1" },
    });

    page.reply({ sessionId: "new-session", title: "原标题 (Branch)" });
    await flush();

    expect(lastPost(page, "forkResult")).toMatchObject({
      requestId: "f1",
      messageId: "a1",
      ok: true,
    });
    // 换的是另一段对话：影子列表整份丢掉重拉，不是在本地截断（回滚才那么做）。
    // 一次快照先读会话表，再按 sessionId 拉第一页——两步都走到了才算真重画。
    page.reply({
      sessions: [
        {
          sessionId: "new-session",
          sessionCwd: "/repo",
          lastActiveAt: "2026-12-04T08:00:00.000Z",
        },
      ],
    });
    await flush();

    const later = page.requests().slice(asked);
    const pull = later.filter((frame) => frame.method === "getMessages");
    expect(pull).toHaveLength(1);
    expect(pull[0].sessionId).toBe("new-session");
  });

  it("fork: a machine that declines (no new session) says so and stays put", async () => {
    const page = await openPage();

    page.post({ command: "forkSession", messageId: "a1", requestId: "f2" });
    await flush();
    // 引擎不受理（会话里没有消息）时回包是空——「正在回复」不再是拒绝的理由，
    // 宿主按自己的会话承载能力决定要不要先中断那一轮（spec ui/message-actions.md
    // 故事 3 场景 8）。
    page.reply(null);
    await flush();

    expect(lastPost(page, "forkResult")).toMatchObject({
      requestId: "f2",
      ok: false,
    });
    expect(page.banner()).toContain("Fork 失败：这条对话还没有可复制的消息");
  });
  it("branch: 没有切点时请求里不带 upToMessageId，成功后状态条点名新标题", async () => {
    const page = await openPage();

    // 输入框里的 `/branch`：整段复制，页面不知道切点（spec
    // commands/branch-command.md「在界面里也能整段另开一条」场景 1）。
    page.post({ command: "forkSession", requestId: "b1" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "branchSession",
      params: {},
    });
    // 键干脆不出现：宿主按「有没有这个字段」分辨「从末尾」与「从某条消息」。
    expect(lastRequest(page).params).not.toHaveProperty("upToMessageId");

    page.reply({ sessionId: "new-session", title: "原标题 (Branch)" });
    await flush();
    // 回执里的 messageId 也缺席（页面不按它定位），title 才有。
    expect(lastPost(page, "forkResult")).toMatchObject({
      requestId: "b1",
      ok: true,
      title: "原标题 (Branch)",
    });
    expect(lastPost(page, "forkResult")).not.toHaveProperty("messageId");
    // 这一端的承载物是状态条：换成哪一条 + 源对话还在 + 回哪儿找（场景 5 / 7）。
    expect(page.banner()).toContain("已复制为「原标题 (Branch)」");
    expect(page.banner()).toContain("源对话还在");
    expect(page.banner()).toContain("/resume");
  });

  it("/clear is clearMessages, and a host that cannot says so", async () => {
    const page = await openPage();

    page.post({ command: "clearChat" });
    await flush();
    expect(lastRequest(page).method).toBe("clearMessages");

    page.post({ command: "clearChat" });
    await flush();
    // -32011：通道放行、这个宿主没接（前台 CLI）。文案要说「这台电脑上的会话
    // 不支持」，而不是「指令没有回执」——后者会让人去查网络。
    page.replyWithError("Not implemented by a foreground CLI session", -32011);
    await flush();
    expect(page.banner()).toContain("这台电脑上的会话不支持这个操作");
  });

  it("首屏会话还没选出来时，模型清单不问宿主，也不留一条错误状态条", async () => {
    const page = loadShim({ token: "jwt" });
    const socket = page.socket();
    socket.onopen?.();
    socket.receive({ type: "auth_ok" });

    // 页面挂载时就发这一条，而首屏的会话列表还没读到（`webviewReady` 都还没来）：
    // 信封里因此没有 sessionId，机器侧的 `getConfiguredModels` 按协议拒掉，一句
    // 「sessionId is required」就以错误色压在首屏上。PWA 从主屏冷启动（manifest 的
    // `start_url` 是 `./`，不带 `?session=`）每次都是这个状态。
    page.post({ command: "getConfiguredModels" });
    await flush();

    expect(page.requests()).toEqual([]);
    expect(page.banner()).toBe("");
    expect(lastPost(page, "configuredModels")).toMatchObject({ models: [] });

    // 会话选定之后同一条命令照常转发——页面就是靠这一次拿到候选。
    page.post({ command: "webviewReady" });
    await flush();
    page.reply({ sessions: [{ sessionId: "s1", sessionCwd: "/tmp" }] });
    await flush();
    page.reply({ sessionId: "s1", permissionMode: "default" });
    await flush();
    page.reply({ messages: [] });
    await flush();
    page.reply({ requests: [] });
    await flush();

    page.post({ command: "getConfiguredModels" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "getConfiguredModels",
      sessionId: "s1",
    });
  });

  it("模型清单与切换都转发给宿主", async () => {
    const page = await openPage();

    page.post({ command: "getConfiguredModels" });
    await flush();
    expect(lastRequest(page).method).toBe("getConfiguredModels");
    page.reply({
      models: [{ name: "claude-sonnet-4", supportsVision: true }],
      currentModel: "claude-opus-4",
    });
    await flush();
    expect(lastPost(page, "configuredModels")).toMatchObject({
      models: [{ name: "claude-sonnet-4", supportsVision: true }],
      currentModel: "claude-opus-4",
    });

    page.post({ command: "setModel", model: "claude-sonnet-4" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "setModel",
      params: { model: "claude-sonnet-4" },
    });
  });

  it("queue surgery: edit/delete are host methods, and a vanished row is reported", async () => {
    const page = await openPage();

    page.post({ command: "updateQueuedMessage", id: "q1", text: "改过的" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "updateQueuedMessage",
      params: { id: "q1", text: "改过的" },
    });
    page.reply({ ok: false });
    await flush();
    expect(lastPost(page, "updateQueuedMessageMissing")).toMatchObject({
      id: "q1",
    });

    page.post({ command: "deleteQueuedMessageById", id: "q1" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "deleteQueuedMessageById",
      params: { id: "q1" },
    });
  });

  it("background tasks: the change notification lands as updateBackgroundTasks", async () => {
    const page = await openPage();
    const tasks = [{ id: "task_1", type: "shell", status: "running" }];

    page.socket().receive({
      method: "backgroundTasksChange",
      params: { tasks },
      sessionId: "s1",
    });
    await flush();
    expect(lastPost(page, "updateBackgroundTasks")).toMatchObject({ tasks });
  });

  it("background tasks: output and stop both answer the dialog", async () => {
    const page = await openPage();

    page.post({ command: "getBackgroundTaskOutput", taskId: "task_1" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "getBackgroundTaskOutput",
      params: { taskId: "task_1" },
    });
    // 宿主回的是信封 `{output}`，webview 读 `output` 本身。
    page.reply({ output: { stdout: "hi", status: "completed" } });
    await flush();
    expect(lastPost(page, "backgroundTaskOutput")).toMatchObject({
      taskId: "task_1",
      output: { stdout: "hi", status: "completed" },
    });

    page.post({ command: "stopBackgroundTask", taskId: "task_1" });
    await flush();
    page.reply({ success: true });
    await flush();
    expect(lastPost(page, "backgroundTaskStopped")).toMatchObject({
      taskId: "task_1",
      success: true,
    });
  });

  it("workflows: runs are read (there is no push)", async () => {
    const page = await openPage();

    // 快照之后紧跟一条读：工作流运行没有「变化就推」的通道（bridge 只为后台任务
    // 发 `backgroundTasksChange`），所以页面自己在每条对齐路径上读一次。
    expect(lastRequest(page).method).toBe("getWorkflowRuns");
    const runs = [{ runId: "run-1", status: "running" }];
    page.reply({ runs });
    await flush();
    expect(lastPost(page, "updateWorkflowRuns")).toMatchObject({ runs });

    // 后台任务变化是同一条刷新源：SDK 的工作流管理器每推进一个阶段、每记一行
    // 日志、跑完都走 `notifyTasksChange()`，桌面端与插件端正是在
    // `onBackgroundTasksChange` 里重读 `getWorkflowRuns`（`desktopHost.ts` /
    // `chatSession.ts`）。少了这一步，页面上跑起来的 workflow 在 `/workflows`
    // 里要等重连 / 重挂才出现。
    page.reply({ runs: [] });
    await flush();
    const before = page.requests().length;
    page.socket().receive({
      method: "backgroundTasksChange",
      params: { tasks: [{ id: "wf_1", type: "workflow", status: "running" }] },
      sessionId: "s1",
    });
    await flush();
    expect(
      page
        .requests()
        .slice(before)
        .map((frame) => frame.method),
    ).toEqual(["getWorkflowRuns"]);
    page.reply({ runs });
    await flush();
    expect(lastPost(page, "updateWorkflowRuns")).toMatchObject({ runs });
  });

  it("workflows: a failed read says so, instead of looking like a session with no runs", async () => {
    const page = await openPage();

    // 读失败曾经是纯 console 的：页面停在首屏那份空列表，`/workflows` 写「暂无
    // 工作流运行」——和「这条会话真的没跑过」一模一样。真实现场是远控通道把超
    // 预算的读回成 -32603（一次 730 KB 的运行列表），手机上从头到尾看不到。
    expect(lastRequest(page).method).toBe("getWorkflowRuns");
    page.replyWithError(
      "getWorkflowRuns: the answer is larger than the remote channel's frame budget" +
        " (730397 bytes over the 524288-byte limit) — ask for a smaller page",
      -32603,
    );
    await flush();

    expect(page.banner()).toContain("工作流运行读取失败");
    expect(page.banner()).toContain("730397");
    // 列表仍是首屏那份空数组：失败不编造运行，也不清掉已缓存的（这里没有）。
    expect(lastPost(page, "updateWorkflowRuns")).toBeUndefined();

    // 只通报一次。这一行说的是「这台机器的运行列表读不出来」，不是每次刷新都
    // 要念一遍的日志；用户关掉之后，下一条同样的失败不该把它叫回来。
    page.bannerClose()?.click();
    page.socket().receive({
      method: "backgroundTasksChange",
      params: { tasks: [] },
      sessionId: "s1",
    });
    await flush();
    expect(lastRequest(page).method).toBe("getWorkflowRuns");
    page.replyWithError("getWorkflowRuns: still over the frame budget", -32603);
    await flush();
    expect(page.banner()).toBe("");
    expect(lastPost(page, "updateWorkflowRuns")).toBeUndefined();
  });

  it("@ suggestions: searchFiles anchored to the session workdir, mapped like the desktop", async () => {
    const page = await openPage();
    const before = page.requests().length;

    page.post({
      command: "requestFileSuggestions",
      filterText: "src",
      requestId: "f1",
    });
    await flush();
    // 一次 `@` 打两条请求：文件建议 + 这个会话有哪些子代理（spec
    // multi-agent/subagent.md「显式子代理调用」）。
    const [filesRequest, agentsRequest] = page.requests().slice(before);
    // 20 条与桌面端同一个上限；`workdir` 不给——宿主按信封 sessionId 自己取。
    expect(filesRequest).toMatchObject({
      method: "searchFiles",
      params: { query: "src", maxResults: 20 },
    });
    expect(agentsRequest).toMatchObject({
      method: "getSubagentConfigurations",
      params: {},
    });

    page.replyTo("getSubagentConfigurations", {
      configurations: [
        { name: "Explore", description: "只读探索代码库" },
        { name: "", description: "没有名字的条目被丢掉" },
      ],
    });
    page.replyTo("searchFiles", {
      files: [
        { path: "src/b.ts", type: "file" },
        { path: "src/", type: "directory" },
        { path: "lib/src.ts", type: "file" },
      ],
    });
    await flush();
    const suggestions = lastPost(page, "fileSuggestionsResponse") as {
      suggestions: Array<Record<string, unknown>>;
    };
    expect(suggestions).toMatchObject({ requestId: "f1", filterText: "src" });
    // 子代理条目排在文件建议前面，`path` 是 `agent:<名称>` 占位符（webview
    // 靠 `agentName` 判它是子代理，不猜 path 前缀）。
    expect(suggestions.suggestions[0]).toMatchObject({
      path: "agent:Explore",
      name: "Explore",
      agentName: "Explore",
      agentDescription: "只读探索代码库",
      icon: "codicon-hubot",
      isDirectory: false,
    });
    expect(
      suggestions.suggestions.slice(1).map((item) => item.relativePath),
    ).toEqual([
      // 名字以过滤词开头（按 basename 判）的排前面，然后目录优先——与桌面端
      // findWorkspaceFiles 同一个顺序，所以 `src.ts` 在前、`b.ts` 在后；
      // `path` 拼回绝对路径，`relativePath` 才是插进正文的那个。
      "src/",
      "lib/src.ts",
      "src/b.ts",
    ]);
    expect(suggestions.suggestions[3]).toMatchObject({
      path: "/tmp/src/b.ts",
      name: "b.ts",
      extension: "ts",
      icon: "codicon-file",
      isDirectory: false,
    });
  });

  it("prompt history: both reads answer historyResponse under the caller's requestId", async () => {
    const page = await openPage();

    // 这条此前是死弹窗：入口与请求都写好了，shim 没有 case、`default:` 也只
    // warnOnce ⇒ 点了永远停在加载中，连告警都没有。
    page.post({ command: "requestHistory", requestId: "h1" });
    await flush();
    expect(lastRequest(page).method).toBe("getPromptHistory");
    page.reply({ history: [{ prompt: "改一下登录" }] });
    await flush();
    expect(lastPost(page, "historyResponse")).toMatchObject({
      requestId: "h1",
      history: [{ prompt: "改一下登录" }],
    });

    page.post({ command: "searchHistory", query: "登录", requestId: "h2" });
    await flush();
    expect(lastRequest(page)).toMatchObject({
      method: "searchPromptHistory",
      params: { query: "登录" },
    });
    page.replyWithError("boom");
    await flush();
    expect(lastPost(page, "historyError")).toMatchObject({ requestId: "h2" });
  });

  it("an unmapped command says so on the page instead of going quiet", async () => {
    const page = await openPage();

    page.post({ command: "somethingNew" });
    await flush();

    // 兜底分支不再只写日志：不回执的后果是界面停在那个动作上，而手机没有终端
    // 可以去看。
    expect(page.banner()).toContain("这个操作在 Web 端还没有接通");
  });

  it("mod 的带与面板：页面自己拉它们，Web 端静默丢弃而不是提示未接通", async () => {
    const page = await openPage();
    const before = page.requests().length;

    // 页面挂载与每次切会话都会发这一条（`ChatApp` 那个 effect：新建对话还没有
    // id 也一样发）。落到兜底分支就等于每开一次页面在顶上弹一句「还没有接通」，
    // 而这不是用户做错的操作，也不该靠「升级机器」解决 —— 一期只做桌面端。
    page.post({ command: "modBandRender" });
    page.post({ command: "modPanelRender" });
    page.post({ command: "modPanelEvent" });
    await flush();

    expect(page.requests()).toHaveLength(before);
    expect(page.banner()).toBe("");
    expect(page.warns.join("\n")).toContain("modBandRender");
  });
});
