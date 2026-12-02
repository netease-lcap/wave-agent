/**
 * Real-host integration suite — the credential pipeline is gone from the wire,
 * and user-preference saves reach the session process instead of being
 * forwarded to the agents.
 *
 * `WAVE_CLI_PATH` points at `fixtures/stdioTee.cjs`, a transparent proxy that
 * forwards stdin/stdout/stderr to the *real* `wave --stdio` CLI untouched and
 * records both directions as JSONL. The assertions therefore read the real
 * host→CLI JSON-RPC payloads instead of mock expectations: the unit layer can
 * only prove "the host did not pass a field to the mocked client", this layer
 * proves the field never reaches the process.
 *
 * Guarded regressions:
 *  - `initialize` / `updateConfig` / `sendMessage` params carrying
 *    apiKey / baseURL / defaultHeaders (the removed host-side user-config
 *    pipeline — spec sso-auth 边界情况「IDE 宿主不再有直连免登录旁路」).
 *  - 设置页保存的用户偏好（语言 / 上下文长度 / 自动记忆）经
 *    `updateUserSettings` 落会话进程的 `~/.wave/settings.json`，**不**下发
 *    `updateConfig` 覆盖层、不重建会话；下一轮对话直接生效
 *    (spec core/agent-config.md「设置实时重载」「用户偏好的保存路径与重建时机」).
 *  - the CLI still reaches the gateway through the *supported* channel
 *    (`WAVE_API_KEY` / `WAVE_BASE_URL` env) once the host stops forwarding
 *    credentials, i.e. removing the pipeline did not break local runs.
 *  - an unauthenticated host reports `isAuthenticated: false` and cannot
 *    silently complete a turn without credentials.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  REALHOST_HOME,
  REALHOST_ROOT,
  assertNoUnexpectedRejections,
  clearFakeModelCredentials,
  clearFakeModelEndpoint,
  createRealHost,
  resetRealHostState,
  startFakeModelServer,
  useFakeModelEndpoint,
  type FakeModelServer,
  type RealHost,
} from "./realHostHarness";

/** Transparent stdio proxy — see the file header for the log format. */
const TEE_SCRIPT = path.resolve(
  process.cwd(),
  "tests/integration/fixtures/stdioTee.cjs",
);
/** The workspace CLI the tee forwards to (same target as the vitest env). */
const REAL_CLI = path.resolve(process.cwd(), "../code/bin/wave-code.js");
const WIRE_LOG = path.join(REALHOST_ROOT, "stdio-wire.jsonl");

/** Credential keys the host must never put on the wire again. */
const CREDENTIAL_KEYS = ["apiKey", "baseURL", "defaultHeaders"];

interface WireLine {
  dir: "req" | "res";
  line?: { method?: string; params?: unknown; result?: unknown };
  raw?: string;
}

/** Every recorded line, both directions, parsed. */
function readWire(): WireLine[] {
  if (!fs.existsSync(WIRE_LOG)) {
    throw new Error(
      `No stdio wire log at ${WIRE_LOG} — the tee did not run (WAVE_CLI_PATH was not honoured?)`,
    );
  }
  return fs
    .readFileSync(WIRE_LOG, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as WireLine);
}

/** Host→CLI requests, in order. */
function requests(wire: WireLine[]) {
  return wire
    .filter((w) => w.dir === "req")
    .map((w) => w.line as { method?: string; params?: unknown });
}

let ctx: RealHost;
let model: FakeModelServer;
let dirA: string;

beforeAll(() => {
  expect(fs.existsSync(TEE_SCRIPT)).toBe(true);
  expect(fs.existsSync(REAL_CLI)).toBe(true);
  // Route the host through the tee *before* the first agent spawns (the
  // resolver memoizes the path inside this test file's module registry).
  process.env.WAVE_CLI_PATH = TEE_SCRIPT;
  process.env.WAVE_STDIO_TEE_LOG = WIRE_LOG;
  process.env.WAVE_STDIO_TEE_CLI = REAL_CLI;
});

beforeEach(async () => {
  dirA = resetRealHostState().dirA;
  model = await startFakeModelServer();
  model.reply("回复：A-OK");
  // Credentials reach the CLI the supported way: process env, not the host
  // payload (`StdioClient` merges `process.env` into the child env).
  useFakeModelEndpoint(model.baseURL);
  ctx = createRealHost();
});

afterEach(async () => {
  await ctx.close();
  await model.close();
  clearFakeModelEndpoint();
  assertNoUnexpectedRejections();
});

async function openProject(dir: string): Promise<void> {
  await ctx.host.handleWebviewMessage({ command: "desktopReady" });
  await ctx.host.handleWebviewMessage({
    command: "desktopSelectRecentWorkdir",
    path: dir,
    host: "local",
  });
  await ctx.waitFor("setInitialState");
}

/**
 * Trigger one settings-page round trip (read or save) and return that reply's
 * `configurationData`.
 *
 * 注意：这里不能用 `ctx.clear()` 后再 `ctx.turn()`——`turn` 要等
 * `setInitialState`，而它正是被 clear 清掉的那条（harness 的既有约束）。
 */
async function readBack(
  action: () => Promise<void>,
): Promise<Record<string, unknown>> {
  const mark = ctx.messages.length;
  await action();
  await vi.waitFor(
    () =>
      expect(
        ctx.messages
          .slice(mark)
          .some((m) => m.command === "configurationResponse"),
      ).toBe(true),
    { timeout: 20_000 },
  );
  return ctx.messages
    .slice(mark)
    .find((m) => m.command === "configurationResponse")!
    .configurationData as Record<string, unknown>;
}

describe("real host · 凭据链路下线后的真实 stdio 报文", () => {
  it("initialize / updateUserSettings / sendMessage 报文里没有 apiKey / baseURL / defaultHeaders", async () => {
    await openProject(dirA);
    await ctx.turn("你好");

    // Save from the settings page: user preferences go straight to the session
    // process (`updateUserSettings` → ~/.wave/settings.json) — no `updateConfig`
    // overlay, no rebuild (spec「用户偏好的保存路径与重建时机」)。
    ctx.clear();
    await ctx.host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: { language: "en-US" },
    });
    await ctx.waitFor("configurationResponse", {
      predicate: (m) =>
        (m.configurationData as { language?: string })?.language === "en-US",
    });

    const reqs = requests(readWire());
    const methods = reqs.map((r) => r.method);
    // Non-vacuous: the tee really captured the host→CLI direction of all three
    // request families this PR touches.
    expect(methods).toContain("initialize");
    expect(methods).toContain("updateUserSettings");
    expect(methods).toContain("sendMessage");
    // 保存用户偏好不重建会话 ⇒ 全程没有 updateConfig。
    expect(methods).not.toContain("updateConfig");

    // …and none of them carries a credential field.
    const offenders = reqs
      .map((r) => JSON.stringify(r))
      .filter((json) => CREDENTIAL_KEYS.some((k) => json.includes(k)));
    expect(offenders).toEqual([]);

    // The one user-settings request that DID go out still carries the
    // non-credential value, so the assertion above is not "we sent nothing".
    const save = reqs.find((r) => r.method === "updateUserSettings");
    expect(JSON.stringify(save?.params)).toContain("en-US");

    // The CLI's own answers never mention the credential keys either (this is
    // what would come back to the webview as configurationData).
    const responses = readWire()
      .filter((w) => w.dir === "res")
      .map((w) => JSON.stringify(w.line ?? {}));
    expect(
      responses.filter((json) => CREDENTIAL_KEYS.some((k) => json.includes(k))),
    ).toEqual([]);
  });

  it("保存用户偏好只写 ~/.wave/settings.json：不重建会话，下一轮直接生效", async () => {
    await openProject(dirA);
    await ctx.turn("第一轮");
    const sessionBefore = ctx.paneSessionId("pane-1");
    expect(sessionBefore).toBeTruthy();

    const mark = ctx.messages.length;
    await ctx.host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: {
        language: "en-US",
        contextLength: 200,
        autoMemoryEnabled: false,
        autoMemoryFrequency: 5,
      },
    });
    // 回执立即给出：设置页展示值来自会话进程读回的 settings.json。
    const response = await ctx.waitFor("configurationResponse", {
      predicate: (m) =>
        (m.configurationData as { language?: string })?.language === "en-US",
    });
    expect(response.configurationData).toMatchObject({
      language: "en-US",
      contextLength: 200,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 5,
    });
    // 成功静默（spec「设置页反馈语义」）：即时提交下控件的新状态就是回执，
    // 写盘成功不弹任何提示。
    expect(
      ctx.messages
        .slice(mark)
        .some(
          (m) =>
            m.command === "showToast" &&
            JSON.stringify(m.toast).includes("保存成功"),
        ),
    ).toBe(false);

    // 落点是**会话进程**的 HOME（远端即远端机器上的该文件），上下文长度落在
    // env.WAVE_CONTEXT_WINDOW（K×1000）。CLI 启动时已自建该文件（插件市场
    // 引导），故此处的写入是「改动既有文件」，watcher 门禁场景见 SDK 单测。
    const settingsFile = path.join(REALHOST_HOME, ".wave", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf-8")) as {
      language?: string;
      autoMemoryEnabled?: boolean;
      autoMemoryFrequency?: number;
      env?: Record<string, string>;
    };
    expect(settings.language).toBe("en-US");
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.autoMemoryFrequency).toBe(5);
    expect(settings.env?.WAVE_CONTEXT_WINDOW).toBe("200000");

    // 不重建会话：同一 sessionId 继续服务（保存只落盘，不 destroy + create）。
    expect(ctx.paneSessionId("pane-1")).toBe(sessionBefore);
    expect(requests(readWire()).map((r) => r.method)).not.toContain(
      "updateConfig",
    );

    // 下一轮（未重启会话）语言指令已进系统提示——实时重载按轮生效。
    model.reply("第二轮 OK");
    await ctx.turn("第二轮");
    await vi.waitFor(
      async () => {
        if (model.sawRequest("Always respond in en-US")) return;
        // watcher 落定前的一轮不含指令：再走一轮（真 CLI + 假模型，成本极低）。
        await ctx.turn("重试等待实时重载");
      },
      { timeout: 20_000 },
    );
    expect(model.sawRequest("Always respond in en-US")).toBe(true);
  });

  it("文件里没有这些键时：空载荷保存不新建键（不被钉住），生效值仍是 SDK 默认 zh-CN", async () => {
    // 回包是**生效视图**（本 PR 起回带 preferenceSources）：机器环境里若预设了
    // WAVE_CONTEXT_WINDOW / WAVE_COMPLETION_MODEL，「未设置态」的前提就不成立
    // （生效值/来源来自 env 而非文件，开发机上很常见）。本用例要验的是「文件里
    // 没有键」这一形态，所以先把该层钉成未提供，否则结果随开发者机器的环境变量
    // 漂移（CI 干净、本机可能已设）。
    const savedContextWindow = process.env.WAVE_CONTEXT_WINDOW;
    const savedCompletionModel = process.env.WAVE_COMPLETION_MODEL;
    delete process.env.WAVE_CONTEXT_WINDOW;
    delete process.env.WAVE_COMPLETION_MODEL;
    try {
      await openProject(dirA);
      await ctx.turn("第一轮");
      const sessionBefore = ctx.paneSessionId("pane-1");

      const settingsFile = path.join(REALHOST_HOME, ".wave", "settings.json");
      // 真 CLI 启动时会自建该文件（插件市场引导），但**不含**本 PR 涉及的四个用户
      // 偏好键——这正是「全新安装」在真机上的形态，先钉住这个前提。
      const before = JSON.parse(fs.readFileSync(settingsFile, "utf-8")) as {
        language?: string;
        autoMemoryEnabled?: boolean;
        autoMemoryFrequency?: number;
        env?: Record<string, string>;
      };
      expect(before.language).toBeUndefined();
      expect(before.autoMemoryEnabled).toBeUndefined();
      expect(before.autoMemoryFrequency).toBeUndefined();
      expect(before.env?.WAVE_CONTEXT_WINDOW).toBeUndefined();

      // 设置页初始值以该文件为**落点**（本 PR 起生效值可能来自更高层，回包附
      // `preferenceSources` 标出来源层）：没有任何层提供 ⇒ 回包里没有这些字段
      // （webview 据此显示「未设置」态：占位符 /「未设置（默认：中文）」项，
      // spec 场景 7），来源层全是 default。
      const shownData = await readBack(() =>
        ctx.host.handleWebviewMessage({ command: "getConfiguration" }),
      );
      expect(shownData).not.toHaveProperty("language");
      expect(shownData).not.toHaveProperty("contextLength");
      expect(shownData).not.toHaveProperty("autoMemoryEnabled");
      expect(shownData).not.toHaveProperty("autoMemoryFrequency");
      // 来源层全列在 `preferenceSources` 里，**每个键恒有来源**（缺省 default）——
      // 键集合 = UserPreferenceKey 全集（补全、下一步编辑建议这些可配项都在内）。
      expect(shownData.preferenceSources).toEqual({
        language: "default",
        contextLength: "default",
        autoMemoryEnabled: "default",
        autoMemoryFrequency: "default",
        completionModel: "default",
        completionEnabled: "default",
        nextEditEnabled: "default",
        enableKnowledgeBase: "default",
        enableReplCoreTools: "default",
        prefersReducedMotion: "default",
        viewMode: "default",
      });

      // 「一个字都没改就点保存」在真机上就是空载荷（webview 的 diff 载荷语义）：
      // 任何键都不得被写进文件——系统环境里已设的 WAVE_CONTEXT_WINDOW 因而不会
      // 被这次保存钉成 200000（spec agent-config 边界说明「省略键 = 不改该键」）。
      await readBack(() =>
        ctx.host.handleWebviewMessage({
          command: "updateConfiguration",
          configurationData: {},
        }),
      );

      const after = JSON.parse(fs.readFileSync(settingsFile, "utf-8")) as {
        language?: string;
        autoMemoryEnabled?: boolean;
        autoMemoryFrequency?: number;
        env?: Record<string, string>;
      };
      expect(after.language).toBeUndefined();
      expect(after.autoMemoryEnabled).toBeUndefined();
      expect(after.autoMemoryFrequency).toBeUndefined();
      expect(after.env?.WAVE_CONTEXT_WINDOW).toBeUndefined();
      // 保存不重建会话（同一 sessionId 继续服务）。
      expect(ctx.paneSessionId("pane-1")).toBe(sessionBefore);
      expect(requests(readWire()).map((r) => r.method)).not.toContain(
        "updateConfig",
      );

      // 语言键从未写进文件 ⇒ 生效值 = SDK 解析链末尾的默认（A 方案：全新安装按
      // zh-CN 回复，不会退化成「不注入 # Language 指令、模型按自身默认回答」）。
      model.reply("第二轮 OK");
      await ctx.turn("第二轮");
      await vi.waitFor(
        async () => {
          if (model.sawRequest("Always respond in zh-CN")) return;
          await ctx.turn("重试等待实时重载");
        },
        { timeout: 20_000 },
      );
      expect(model.sawRequest("Always respond in zh-CN")).toBe(true);
    } finally {
      if (savedContextWindow === undefined) {
        delete process.env.WAVE_CONTEXT_WINDOW;
      } else {
        process.env.WAVE_CONTEXT_WINDOW = savedContextWindow;
      }
      if (savedCompletionModel === undefined) {
        delete process.env.WAVE_COMPLETION_MODEL;
      } else {
        process.env.WAVE_COMPLETION_MODEL = savedCompletionModel;
      }
    }
  });

  it("全新安装形态（文件里没有 language）：保存回执即已重载，紧接的下一轮就用新语言", async () => {
    await openProject(dirA);
    await ctx.turn("第一轮");
    const sessionBefore = ctx.paneSessionId("pane-1");

    const settingsFile = path.join(REALHOST_HOME, ".wave", "settings.json");
    const before = JSON.parse(fs.readFileSync(settingsFile, "utf-8")) as {
      language?: string;
    };
    // 前提：文件里没有 language 键（全新安装形态）。
    expect(before.language).toBeUndefined();
    expect(model.sawRequest("Always respond in zh-CN")).toBe(true);

    // 设置页选中「英文」后保存（真实 updateUserSettings RPC）。
    await readBack(() =>
      ctx.host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: { language: "en-US" },
      }),
    );

    // 写后显式重载是**同步**的（bridge 在回包前 await）：回执到手即已生效，
    // 紧接的下一轮就带新语言指令——不存在「等 watcher 落定」的竞态窗口
    // （spec core/agent-config.md「设置实时重载」：保存 ⇒ 下一轮生效）。
    model.reply("第二轮 OK");
    await ctx.turn("第二轮");
    expect(model.sawRequest("Always respond in en-US")).toBe(true);
    // 且不重建会话（同一 sessionId 继续服务）。
    expect(ctx.paneSessionId("pane-1")).toBe(sessionBefore);
    expect(requests(readWire()).map((r) => r.method)).not.toContain(
      "updateConfig",
    );
  });

  it("机器环境变量提供的上下文长度按生效值回给设置页，并标明来源层 env", async () => {
    // 企业机器上预设的 WAVE_CONTEXT_WINDOW：用户级 settings.json 里没有这个键，
    // 生效值来自机器环境变量。设置页必须显示**生效值**（64K）并标明来源层，否则
    // 「显示值与生效值分叉」（spec 场景 8 与边界说明「用户偏好的层与来源」）。
    // 会话进程从宿主 process.env 继承（StdioClient 合并 process.env），所以在这里
    // 设值即可——必须在第一个 CLI 子进程 spawn 之前。
    process.env.WAVE_CONTEXT_WINDOW = "64000";
    try {
      await openProject(dirA);

      const shownData = await readBack(() =>
        ctx.host.handleWebviewMessage({ command: "getConfiguration" }),
      );

      expect(shownData.contextLength).toBe(64);
      // 来源不是 Remote ⇒ 设置页不置灰、不显示「由组织配置管理」（只对 remote 那样）。
      expect(shownData.preferenceSources).toMatchObject({
        contextLength: "env",
      });
      // 用户级文件里始终没有这个键（来源是 env，不是 user）。
      const settingsFile = path.join(REALHOST_HOME, ".wave", "settings.json");
      const file = JSON.parse(fs.readFileSync(settingsFile, "utf-8")) as {
        env?: Record<string, string>;
      };
      expect(file.env?.WAVE_CONTEXT_WINDOW).toBeUndefined();
    } finally {
      delete process.env.WAVE_CONTEXT_WINDOW;
    }
  });

  it("宿主不再转发凭据后，CLI 仍能经 WAVE_API_KEY / WAVE_BASE_URL 打通模型", async () => {
    await openProject(dirA);
    await ctx.turn("走 env 通道");

    // A full turn completed: the request really left the process to the fake
    // model server, i.e. removing the host-side pipeline did not break the
    // supported (env / SSO / 企业下发) configuration channels.
    expect(model.sawRequest("走 env 通道")).toBe(true);
    expect(ctx.streamedText()).toContain("回复：A-OK");
  });

  it("未登录时宿主如实回带未登录（webview 据此禁用发送入口），且不发模型请求", async () => {
    // No SSO token (throwaway HOME has no auth.json), no WAVE_API_KEY /
    // WAVE_BASE_URL, no 企业下发. The model stays configured — the CLI resolves
    // it from WAVE_MODEL, which is what a real user's `/model` choice would be;
    // dropping it too would replace the missing-credential path under test with
    // a "no model configured" configuration error.
    clearFakeModelCredentials();

    await openProject(dirA);

    // The host's own state is honest — nothing in the removed pipeline can
    // pretend the user is authenticated. These two fields are exactly what the
    // webview's send-entry gate reads (ChatApp derives
    // `disabled`/`data-placeholder` from `setInitialState.isAuthenticated`),
    // so pinning them here is what makes the UI gate meaningful on a real
    // machine — the gate itself is asserted at the webview layer
    // (packages/webview/e2e/desktop-unauthenticated-input-disabled.e2e.ts and
    // tests/webview/unauthenticatedInputDisabled.test.tsx).
    expect(ctx.last("setInitialState")?.isAuthenticated).toBe(false);
    // 账户卡片比 setInitialState 晚一个 RPC：宿主先问该主机的 getAuthStatus 再推
    // 卡片（「没查过」不等于「未登录」，见 syncAccountCard），所以这里等它到达，
    // 而不是假设它与 setInitialState 同一拍推出去。
    await ctx.waitFor("desktopAccountInfo");
    expect(ctx.last("desktopAccountInfo")?.isAuthenticated).toBe(false);

    // …and the wire carries no credential the CLI could silently use.
    const reqs = requests(readWire());
    expect(reqs.map((r) => r.method)).toContain("initialize");
    expect(
      reqs
        .map((r) => JSON.stringify(r))
        .filter((json) => CREDENTIAL_KEYS.some((k) => json.includes(k))),
    ).toEqual([]);

    // 绕过 UI 直接让宿主发一轮：未登录时不得调用模型（入口禁用之外的第二道事实——
    // 即使有人绕过置灰的输入框，也不会白跑通）。用户消息被回显进 pane，但本地模型
    // 服务端收不到任何请求，也永远不会有回复 / 流结束。
    ctx.clear();
    // Fire-and-forget on purpose: without credentials the RPC never settles
    // (observed: still pending after 60s, no error surfaced), so awaiting it
    // would only hang. `afterEach`'s dispose rejects it — the
    // "[DesktopHost] 发送消息失败" stderr line in this test's output is that
    // expected teardown, not a failure (the pending RPC is what makes the
    // absence of a reply observable).
    void ctx.host
      .handleWebviewMessage({ command: "sendMessage", text: "无凭据" })
      .catch(() => {});
    await ctx.waitFor("startStreaming");
    await new Promise((r) => setTimeout(r, 3_000));

    expect(model.requests).toHaveLength(0);
    expect(ctx.of("endStreaming")).toHaveLength(0);
    expect(ctx.streamedText()).toBe("");
  });
});
