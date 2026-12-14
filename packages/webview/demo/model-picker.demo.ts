import { test } from "../e2e/utils/webviewTestHarness.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { MockDataGenerator } from "../e2e/fixtures/mockData.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";

/**
 * 输入卡片底栏的模型选择器（spec ui/model-selection.md「输入卡片底栏切换模型」）。
 * 清单与当前模型由宿主下发，页面挂载即拉；截图取「下拉展开」态。
 */
const MODELS = [
  { name: "claude-sonnet-4-5", supportsVision: true },
  { name: "gpt-4o", supportsVision: true },
  { name: "deepseek-v3.2", supportsVision: false },
  { name: "glm-5.2", supportsVision: false },
];

test.describe("Product Spec: 输入卡片底栏模型选择器", () => {
  test("should capture model picker screenshot", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);

    await injector.simulateExtensionMessage("setInitialState", {
      messages: [],
      isStreaming: false,
      sessions: [],
      isAuthenticated: true,
      permissionMode: "default",
      session: {
        id: "s-model-1",
        sessionType: "main",
        workdir: "/Users/dev/projects/wave",
        lastActiveAt: Date.now(),
      },
    });

    await injector.updateMessages([
      MockDataGenerator.createUserMessage(
        "帮我分析 PaymentService 的并发问题，看看有没有竞态条件",
      ),
      MockDataGenerator.createAssistantMessage(
        "我已经分析了 PaymentService 的代码，发现 `processPayment` 方法中存在竞态条件。当前的悲观锁实现会导致高并发下性能下降，建议改用乐观锁...",
      ),
    ]);
    await injector.endStreaming();

    // 挂载即向宿主拉清单（底栏要显示当前模型，不等用户敲命令）。
    await injector.waitForMessage("getConfiguredModels");
    await injector.simulateExtensionMessage("configuredModels", {
      models: MODELS,
      currentModel: "claude-sonnet-4-5",
    });

    const trigger = webviewPage.getByTestId("model-picker-trigger");
    await trigger.click();

    await webviewPage.waitForSelector(".model-picker-item", {
      state: "visible",
      timeout: 5000,
    });

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-model-picker.webp",
    );
  });
});
