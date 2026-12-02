import { test, expect } from "../e2e/utils/desktopTestHarness.js";
import type { Message } from "wave-agent-sdk/types";
import { seedSidebarSessions } from "./sidebarSeed.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { MockDataGenerator } from "../e2e/fixtures/mockData.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";

/**
 * Screenshot generation only — 给 docs/tutorials.md「四、实现端到端自动化测试」配图，
 * 不承担回归（行为断言在 e2e/ 里：SendUserFile 的诉求见 docs/specs/core/send-user-file-tool.md）。
 *
 * 拍一次 `/verify` 的结果画面：结论在前，驱动过程中截的证据图以 SendUserFile 的
 * 交付卡片列出（每张一行、点击在右侧面板打开）。不另画示意图。
 * The shared webview bundle must be rebuilt first (node esbuild.config.mjs).
 */
const DIR = "/Users/dev/projects/wave-agent";
const EVIDENCE = `${DIR}/.wave/verify`;

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** 交付的三张证据图（`data.attachments`，形状对齐 SDK 的 SendUserFile 结果）。 */
const attachments = [
  { path: `${EVIDENCE}/verify-login-empty-submit.png`, kind: "image" },
  { path: `${EVIDENCE}/verify-login-wrong-password.png`, kind: "image" },
  { path: `${EVIDENCE}/verify-login-redirect.png`, kind: "image" },
];

const verifyMessage: Message = {
  id: "msg_a1",
  role: "assistant",
  timestamp: "2025-07-09T10:30:00.000Z",
  blocks: [
    {
      type: "text",
      content: [
        "**PASS** —— 三条路径都在真浏览器里驱动过，改动确实生效：",
        "",
        "- 空邮箱直接提交：按钮不再卡在加载态，输入框下方出现提示；",
        "- 密码错误：提示文案取自新端点的 `error.message`，不再是 `undefined`；",
        "- 正确凭据：跳转 `/dashboard`，写进 localStorage 的是 `access_token`。",
        "",
        "驱动时截了三张图，放在本机 `.wave/verify/`：",
      ].join("\n"),
    },
    {
      type: "tool",
      name: "SendUserFile",
      parameters: JSON.stringify({ files: attachments.map((f) => f.path) }),
      result: "3 files delivered.",
      stage: "end",
      success: true,
      id: "tool_send_file_1",
      data: {
        attachments,
        caption: "验证证据（Chromium 1280×800，本地 dev server）",
      },
    },
  ],
};

test.describe("Desktop /verify evidence", () => {
  test("capture verify verdict with delivered screenshots", async ({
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
      { sessionId: "s-vf-1", title: "验证登录表单的改动" },
    ]);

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
      MockDataGenerator.createUserMessage("/verify 刚改的登录表单", "msg_u1"),
      verifyMessage,
    ]);

    const delivered = webviewPage.locator(".delivered-files");
    await expect(delivered).toBeVisible();
    await expect(delivered).toContainText("verify-login-empty-submit.png");
    await expect(delivered).toContainText("验证证据");

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-verify-evidence.webp",
    );
  });
});
