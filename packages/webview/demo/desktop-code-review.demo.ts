import { test, expect } from "../e2e/utils/desktopTestHarness.js";
import type { Message } from "wave-agent-sdk/types";
import { seedSidebarSessions } from "./sidebarSeed.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { MockDataGenerator } from "../e2e/fixtures/mockData.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";

/**
 * Screenshot generation only — 给 docs/tutorials.md「十一、代码评审」配图，不承担回归
 * （行为断言在 e2e/ 里，规格见 docs/specs/ui/findings-card.md）。
 *
 * 拍的是真渲染：`/code-review` 的 ReportFindings 结果带 `data.findings` 时，消息里
 * 那一块由 FindingsCard 画成清单卡（折叠态每条一行、点开才出细节），不另画示意图。
 * The shared webview bundle must be rebuilt first (node esbuild.config.mjs).
 */
const DIR = "/Users/dev/projects/wave-agent";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** 一次真实形态的审查结果：4 个文件 5 条，核实结论与严重程度各不相同。 */
const REVIEW = {
  level: "medium",
  count: 5,
  findings: [
    {
      file: "src/components/LoginForm.tsx",
      line: 31,
      summary:
        "`setLoading(true)` 之后没有 `finally` 复位：`api.login` 抛错时按钮会永久停在加载态，用户只能刷新页面。",
      short_summary: "登录失败后按钮停在加载态",
      failure_scenario:
        "密码输错 → `api.login` 抛错 → `setLoading(false)` 永不执行 → 「登录」按钮一直 disabled，再点也没反应。",
      verdict: "CONFIRMED",
      severity: "important",
      category: "correctness",
    },
    {
      file: "src/components/LoginForm.tsx",
      line: 26,
      summary:
        "空值校验直接 `return`，没有给用户任何提示：表单看起来「点了没反应」。",
      short_summary: "空值校验静默返回",
      failure_scenario:
        "只填了密码就点登录 → 什么都不发生，输入框也没有报错提示。",
      severity: "nit",
      category: "ux",
    },
    {
      file: "src/hooks/useAuth.ts",
      line: 18,
      summary:
        "端点已改成 `/auth/login`，错误处理却仍读 `err.response.data.message`；新端点返回 `{ error: { message } }`，提示会是 undefined。",
      short_summary: "错误提示读旧字段，失败时显示 undefined",
      failure_scenario:
        "后端返回 401 → 取到 `undefined` → 界面弹出「undefined」，看不出是密码错误还是服务异常。",
      verdict: "CONFIRMED",
      severity: "important",
      category: "correctness",
    },
    {
      file: "src/hooks/useAuth.ts",
      line: 24,
      summary:
        "新端点把令牌字段改名为 `access_token`，这里仍读 `res.data.token`，会把 `undefined` 写进 localStorage。",
      short_summary: "令牌字段名没跟着改",
      failure_scenario:
        "登录成功 → `res.data.token` 为 undefined → 写入 localStorage → 下一个请求带 `Bearer undefined`，401 连环失败。",
      verdict: "PLAUSIBLE",
      category: "correctness",
    },
    {
      file: "src/api/client.ts",
      line: 12,
      summary:
        "`baseURL` 读 `AUTH_BASE_URL`，但 `.env.example` 里没有这个变量，新同事照文档配完跑不起来。",
      short_summary: "环境变量没进 .env.example",
      severity: "pre_existing",
      category: "docs",
    },
  ],
};

const findingsMessage: Message = {
  id: "msg_a1",
  role: "assistant",
  timestamp: "2025-07-09T10:30:00.000Z",
  blocks: [
    {
      type: "tool",
      name: "ReportFindings",
      parameters: JSON.stringify({ level: "medium" }),
      result: "5 findings reported.",
      stage: "end",
      success: true,
      id: "tool_findings_1",
      data: REVIEW,
    },
  ],
};

test.describe("Desktop /code-review findings card", () => {
  test("capture findings card with one row expanded", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 1080, height: 780 });

    await injector.simulateExtensionMessage("setInitialState", initialState);
    await injector.simulateExtensionMessage("desktopWorkdirState", {
      workdir: DIR,
      recentWorkdirs: [DIR],
    });
    await webviewPage.waitForSelector('[data-testid="chat-container"]', {
      timeout: 5000,
    });
    await seedSidebarSessions(injector, DIR, [
      { sessionId: "s-cr-1", title: "评审登录模块的改动" },
    ]);

    // 真宿主挂载后就推账户快照与登录态；缺 authStatusResponse 时发送入口会停在
    // 「请先登录后再发送消息」，与「刚审完一次」的画面自相矛盾。
    const user = { id: "user-1", email: "alice@example.com" };
    await injector.simulateExtensionMessage("desktopAccountInfo", {
      isAuthenticated: true,
      user,
    });
    await injector.simulateExtensionMessage("authStatusResponse", {
      isAuthenticated: true,
      user,
    });

    await injector.updateMessages([
      MockDataGenerator.createUserMessage("/code-review", "msg_u1"),
      findingsMessage,
    ]);

    const card = webviewPage.locator(".findings-card");
    await expect(card).toBeVisible();
    await expect(card).toContainText("代码审查");
    await expect(card).toContainText("5 个发现");
    await expect(card).toContainText("应用修复");

    // 细节只在点开那一行之后出现：完整陈述、失效场景、可点的 file:line。
    await webviewPage.locator(".finding-row-head").first().click();
    await expect(webviewPage.locator(".finding-detail").first()).toBeVisible();

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-code-review-findings.webp",
    );
  });
});
