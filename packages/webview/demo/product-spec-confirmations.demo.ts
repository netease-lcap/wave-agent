import { test } from "../e2e/utils/webviewTestHarness.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import {
  EDIT_TOOL_NAME,
  BASH_TOOL_NAME,
  ASK_USER_QUESTION_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type Message,
} from "wave-agent-sdk";
import {
  screenshotWebp,
  elementScreenshotWebp,
} from "../e2e/utils/screenshot.js";

test.describe("Product Specification Screenshots - Confirmations", () => {
  test("capture confirmation features", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);

    // Set viewport size for better screenshots. The dialog grows up to its
    // 640px max-width, enough for the four-button bash action bar to show
    // full labels; narrower viewports truncate the button texts.
    await webviewPage.setViewportSize({ width: 700, height: 800 });

    // Provide initial state with valid configuration
    await injector.simulateExtensionMessage("setInitialState", {
      messages: [],
      isStreaming: false,
      sessions: [],
      isAuthenticated: true,
      permissionMode: "default",
    });

    // 10. Ask User Question - 显示确认对话框
    const askUserMessage: Message = {
      id: "msg_demo_ask",
      role: "assistant",
      timestamp: "2025-07-09T10:30:00.000Z",
      blocks: [
        {
          type: "tool",
          name: ASK_USER_QUESTION_TOOL_NAME,
          stage: "running",
          parameters: JSON.stringify({
            questions: [
              {
                header: "缓存方案",
                question: "支付服务应该采用哪种缓存策略？",
                options: [
                  {
                    label: "Redis Cluster",
                    description: "分布式缓存，高可用，支持自动故障转移",
                  },
                  {
                    label: "Redis Sentinel",
                    description: "主从架构，自动故障转移，适合中等规模",
                  },
                ],
              },
            ],
          }),
        },
      ],
    };
    await injector.updateMessages([askUserMessage]);

    // 显示确认对话框
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "ask-user-123",
      toolName: ASK_USER_QUESTION_TOOL_NAME,
      confirmationType: "问题待回答",
      toolInput: {
        questions: [
          {
            header: "缓存方案",
            question: "支付服务应该采用哪种缓存策略？",
            options: [
              {
                label: "Redis Cluster",
                description: "分布式缓存，高可用，支持自动故障转移",
              },
              {
                label: "Redis Sentinel",
                description: "主从架构，自动故障转移，适合中等规模",
              },
            ],
          },
        ],
      },
    });

    await webviewPage.waitForSelector(".confirmation-dialog");
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-ask-user.webp",
    );

    // 关闭确认对话框以便继续其他截图
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await webviewPage.waitForSelector(".confirmation-dialog", {
      state: "hidden",
    });

    // 10.1 Ask User Question - 多个问题（带分页导航）
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "ask-user-multi",
      toolName: ASK_USER_QUESTION_TOOL_NAME,
      confirmationType: "问题待回答",
      toolInput: {
        questions: [
          {
            header: "缓存方案",
            question: "支付服务应该采用哪种缓存策略？",
            options: [
              {
                label: "Redis Cluster",
                description: "分布式缓存，高可用，支持自动故障转移",
              },
              {
                label: "Redis Sentinel",
                description: "主从架构，自动故障转移，适合中等规模",
              },
            ],
          },
          {
            header: "数据库",
            question: "账务数据使用哪种存储？",
            options: [
              {
                label: "PostgreSQL",
                description: "强一致性，支持复杂事务与外键约束",
              },
              { label: "TiDB", description: "分布式 NewSQL，水平扩展能力强" },
            ],
          },
          {
            header: "部署方式",
            question: "服务以何种方式部署？",
            options: [
              { label: "Kubernetes", description: "容器编排，弹性伸缩" },
              { label: "虚拟机", description: "传统部署，运维成熟" },
            ],
          },
        ],
      },
    });
    const multiQuestionDialog = webviewPage.locator(".confirmation-dialog");
    await multiQuestionDialog.waitFor({ state: "visible" });
    // 选中当前问题的一个选项，展示分页启用态；等已答段着色过渡（0.15s）走完再截
    await webviewPage.locator(".option-item").first().click();
    await multiQuestionDialog.locator(".question-progress-seg.done").waitFor();
    await webviewPage.waitForTimeout(300);
    await elementScreenshotWebp(
      multiQuestionDialog,
      "../../docs/public/screenshots/spec-ask-user-multi.webp",
    );
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await webviewPage.waitForSelector(".confirmation-dialog", {
      state: "hidden",
    });

    // 10.2 Ask User Question - 多选（可勾选多个选项）
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "ask-user-multiselect",
      toolName: ASK_USER_QUESTION_TOOL_NAME,
      confirmationType: "问题待回答",
      toolInput: {
        questions: [
          {
            header: "重构范围",
            question: "哪些模块需要优先重构？",
            multiSelect: true,
            options: [
              {
                label: "PaymentService",
                description: "核心支付逻辑，存在并发隐患",
              },
              {
                label: "TransactionLogger",
                description: "审计日志写入，可异步化",
              },
              { label: "RefundHandler", description: "退款流程，与支付强耦合" },
            ],
          },
        ],
      },
    });
    const multiSelectDialog = webviewPage.locator(".confirmation-dialog");
    await multiSelectDialog.waitFor({ state: "visible" });
    // 勾选多个选项，展示多选态
    await webviewPage.locator(".option-item").nth(0).click();
    await webviewPage.locator(".option-item").nth(1).click();
    await elementScreenshotWebp(
      multiSelectDialog,
      "../../docs/public/screenshots/spec-ask-user-multiselect.webp",
    );
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await webviewPage.waitForSelector(".confirmation-dialog", {
      state: "hidden",
    });

    // 11. Permission Mode Select - Show all three modes
    const inputContainer = webviewPage.locator(".input-container");
    const permissionModeSelect = webviewPage.locator(".permission-mode-select");

    // Mode 1: Default (修改前询问)
    await injector.simulateExtensionMessage("updatePermissionMode", {
      mode: "default",
    });
    await webviewPage.waitForSelector(".permission-mode-select");
    await permissionModeSelect.focus();
    await elementScreenshotWebp(
      inputContainer,
      "../../docs/public/screenshots/spec-permission-mode-default.webp",
    );

    // Mode 2: Accept Edits (自动接受修改)
    await injector.simulateExtensionMessage("updatePermissionMode", {
      mode: "acceptEdits",
    });
    await permissionModeSelect.focus();
    await elementScreenshotWebp(
      inputContainer,
      "../../docs/public/screenshots/spec-permission-mode-accept.webp",
    );

    // Mode 3: Plan Mode (计划模式)
    await injector.simulateExtensionMessage("updatePermissionMode", {
      mode: "plan",
    });
    await permissionModeSelect.focus();
    await elementScreenshotWebp(
      inputContainer,
      "../../docs/public/screenshots/spec-permission-mode-plan.webp",
    );

    // Reset to default for remaining screenshots
    await injector.simulateExtensionMessage("updatePermissionMode", {
      mode: "default",
    });

    // 15. Plan 确认对话框 - 只显示确认对话框组件
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "plan-confirm-001",
      confirmationType: "计划执行确认",
      toolName: EXIT_PLAN_MODE_TOOL_NAME, // "ExitPlanMode"
      planContent: `## PaymentService 高并发重构计划

### 第一阶段：乐观锁引入
- 在 PaymentRepository 中添加 version 字段
- 实现 withOptimisticLock 中间件
- 处理乐观锁冲突重试逻辑

### 第二阶段：缓存层接入
- 引入 Redis 作为热数据缓存
- 实现缓存失效策略（TTL + 主动失效）
- 添加缓存命中率监控

### 第三阶段：异步化改造
- 将审计日志改为异步写入
- 接入消息队列处理非核心流程
- 性能基准测试与对比`,
    });
    const planConfirmDialog = webviewPage.locator(".confirmation-dialog");
    await planConfirmDialog.waitFor({ state: "visible" });
    await elementScreenshotWebp(
      planConfirmDialog,
      "../../docs/public/screenshots/spec-plan-confirm.webp",
    );

    // 关闭当前确认对话框
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await planConfirmDialog.waitFor({ state: "detached" });

    // 15.1 EnterPlanMode 确认对话框 - 简洁选项（仅批准/拒绝）
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "enter-plan-mode-001",
      confirmationType: "进入计划模式确认",
      toolName: ENTER_PLAN_MODE_TOOL_NAME, // "EnterPlanMode"
      toolInput: {},
      hidePersistentOption: true,
    });
    const enterPlanDialog = webviewPage.locator(".confirmation-dialog");
    await enterPlanDialog.waitFor({ state: "visible" });
    await elementScreenshotWebp(
      enterPlanDialog,
      "../../docs/public/screenshots/spec-enter-plan-mode.webp",
    );

    // 关闭当前确认对话框
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await enterPlanDialog.waitFor({ state: "detached" });

    // 16. 代码修改确认对话框 - 只显示确认对话框组件
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "edit-confirm-001",
      confirmationType: "代码修改确认",
      toolName: EDIT_TOOL_NAME, // "Edit"
      toolInput: {
        file_path: "/src/services/payment/PaymentService.ts",
        old_string:
          'const result = await this.db.query("SELECT * FROM payments WHERE id = ?", tx.id);',
        new_string:
          'const result = await this.db.query("SELECT * FROM payments WHERE id = $1", [tx.id]);',
      },
    });
    const editConfirmDialog = webviewPage.locator(".confirmation-dialog");
    await editConfirmDialog.waitFor({ state: "visible" });
    await elementScreenshotWebp(
      editConfirmDialog,
      "../../docs/public/screenshots/spec-edit-confirm.webp",
    );

    // 关闭当前确认对话框
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await editConfirmDialog.waitFor({ state: "detached" });

    // 17. MCP 工具确认对话框
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "mcp-confirm-001",
      confirmationType: "MCP 工具确认",
      toolName: "mcp__jira__create_issue",
      toolInput: {
        title: "PaymentService 乐观锁支持",
        description: "为支付服务引入乐观锁机制，处理并发更新冲突",
        priority: "high",
        tags: ["payment", "concurrency", "refactor"],
      },
    });
    const mcpConfirmDialog = webviewPage.locator(".confirmation-dialog");
    await mcpConfirmDialog.waitFor({ state: "visible" });
    await elementScreenshotWebp(
      mcpConfirmDialog,
      "../../docs/public/screenshots/spec-mcp-tool-confirm.webp",
    );

    // 关闭当前确认对话框
    // 关闭确认卡走真实用户动作：卡片在消息流里、不再独占焦点（spec ui/confirm-ui.md），
    // Esc 只在焦点落在卡内时才生效，从别处按是没有反应的。
    await webviewPage.locator('[data-testid="confirmation-dismiss"]').click();
    await mcpConfirmDialog.waitFor({ state: "detached" });

    // 18. Bash运行确认对话框 - 只显示确认对话框组件
    await injector.simulateExtensionMessage("showConfirmation", {
      confirmationId: "bash-confirm-001",
      confirmationType: "Bash 命令执行确认",
      toolName: BASH_TOOL_NAME, // "Bash"
      toolInput: {
        command: "pnpm -F @nebula/payment-service test -- --coverage",
        description: "运行支付服务测试套件并生成覆盖率报告",
      },
    });
    const bashConfirmDialog = webviewPage.locator(".confirmation-dialog");
    await bashConfirmDialog.waitFor({ state: "visible" });
    await elementScreenshotWebp(
      bashConfirmDialog,
      "../../docs/public/screenshots/spec-bash-confirm.webp",
    );
  });
});
