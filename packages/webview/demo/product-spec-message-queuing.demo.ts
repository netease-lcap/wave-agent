import { test } from "../e2e/utils/webviewTestHarness.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { MockDataGenerator } from "../e2e/fixtures/mockData.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";

// Realistic Chinese dev-task queue messages (varying length; at least one long enough to ellipsize)
const QUEUE = [
  {
    id: "mq-0",
    content: "顺便帮乐观锁中间件补一组单元测试，覆盖并发写入时的版本号冲突场景",
  },
  {
    id: "mq-1",
    content: "把 PaymentService 里的重复重试逻辑抽成一个通用的指数退避工具函数",
  },
  {
    id: "mq-2",
    content: "给订单状态机加上非法状态流转的日志告警，方便线上排查",
  },
  {
    id: "mq-3",
    content:
      "梳理一下这次改动涉及的数据库迁移，确认回滚脚本是否完整，并在 CI 里加一个迁移演练的 job，避免上线时才发现字段不兼容导致回滚困难的问题",
  },
  { id: "mq-4", content: "更新 README 里的本地启动说明，补上新增的环境变量" },
  {
    id: "mq-5",
    content: "排查一下压测时偶发的连接池耗尽，看看是不是慢查询没释放连接",
  },
  { id: "mq-6", content: "把这次分析结论整理成一份简短的技术方案文档" },
];

test.describe("Product Specification Screenshots - Message Queuing", () => {
  test("capture message queuing features", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);

    // Set viewport size for better screenshots (simulating VS Code sidebar)
    await webviewPage.setViewportSize({ width: 400, height: 800 });

    // Provide initial state (AI is streaming a response)
    await injector.simulateExtensionMessage("setInitialState", {
      messages: [
        MockDataGenerator.createUserMessage(
          "帮我分析 PaymentService 的分布式事务实现，看看有没有竞态条件",
        ),
        MockDataGenerator.createAssistantMessage(
          "好的，我正在扫描支付服务代码，分析事务边界和并发控制机制...",
        ),
      ],
      isStreaming: true,
      sessions: [],
      isAuthenticated: true,
      permissionMode: "default",
    });

    // 1. During streaming the bottom bar shows the abort (停止) button; the
    //    send/queue button is not rendered. Typing while streaming still
    //    queues the message (handled by the extension).
    await webviewPage.focus('[data-testid="message-input"]');
    await webviewPage.keyboard.type(
      "顺便帮乐观锁中间件补一组单元测试，覆盖并发写入时的版本号冲突场景",
    );

    const abortBtn = webviewPage.getByTestId("abort-btn");
    await abortBtn.waitFor({ state: "visible" });
    await abortBtn.locator(".abort-glyph").waitFor({ state: "visible" });

    // Clear input to simulate real behavior (input cleared after message queued)
    await webviewPage.fill('[data-testid="message-input"]', "");

    // Inject a multi-item queue
    await injector.updateQueue(QUEUE);

    const queuePanel = webviewPage.getByTestId("queued-message-list");
    await queuePanel.waitFor({ state: "visible" });

    // 2. Collapsed state (default): only the first item is visible
    await webviewPage
      .getByTestId("queued-item-mq-0")
      .waitFor({ state: "visible" });
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-queue-collapsed.webp",
    );

    // 3. Expanded state: click header to expand, multiple single-line items visible
    await queuePanel.locator(".queued-message-list-header").click();
    await webviewPage
      .getByTestId("queued-item-mq-1")
      .waitFor({ state: "visible" });
    await webviewPage
      .getByTestId("queued-item-mq-6")
      .waitFor({ state: "visible" });

    // Each item exposes the inline edit / ↑立即发送 / delete SVG action buttons
    await webviewPage
      .getByTestId("queued-edit-mq-1")
      .waitFor({ state: "visible" });
    const sendNowBtn = webviewPage.getByTestId("queued-send-mq-1");
    await sendNowBtn.waitFor({ state: "visible" });
    await sendNowBtn.locator("svg").waitFor({ state: "visible" });
    await webviewPage
      .getByTestId("queued-delete-mq-1")
      .waitFor({ state: "visible" });

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-queued-message.webp",
    );

    // 4. Editing state: click a message's edit button -> the read-only inline
    //    chip "编辑队列消息" appears inside the input, and the item is marked editing
    // 先 hover 该行（动作按钮是行内 hover 才显形的），再普通 click：展开动画期间行还在
    // 位移，带 force 的点击会跳过「元素已稳定」检查、落到上一行去。
    await webviewPage.getByTestId("queued-item-mq-1").hover();
    await webviewPage.getByTestId("queued-edit-mq-1").click();
    const editChip = webviewPage
      .getByTestId("message-input")
      .locator(".queued-edit-chip");
    await editChip.waitFor({ state: "visible" });
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-queue-editing.webp",
    );
  });
});
