import { describe, it, expect } from "vitest";
import { sendUserMessageTool } from "../../src/tools/sendUserMessageTool.js";
import { SEND_USER_MESSAGE_TOOL_NAME } from "../../src/constants/tools.js";
import {
  hasToolResultRenderer,
  renderToolResultData,
} from "../../src/tools/resultData/index.js";
import { stripToolResultDataForStorage } from "../../src/tools/resultData/strip.js";
import type { ToolContext } from "../../src/tools/types.js";

/**
 * `SendUserMessage` 是 CLI 聚焦视图的答复信道（spec `ui/focus-view-cli.md`）：
 * 屏幕上只留用户自己的消息与这次调用的正文，所以 `data.message` 是**给用户看的
 * 那段话**，`content` 只是模型侧的回执 —— 两者不能混（混了答案就在转录里出现两
 * 次，且渲染器再返回一次就是三份）。
 */
describe("SendUserMessage Tool", () => {
  // 这个工具不读工作目录，上下文对它没有意义。
  const context = {} as ToolContext;

  it("挂着宿主按名字查的那份配置，且平铺声明", () => {
    expect(sendUserMessageTool.name).toBe(SEND_USER_MESSAGE_TOOL_NAME);
    expect(sendUserMessageTool.config.function.name).toBe("SendUserMessage");
    // 唯一必填参数就是答复正文。
    expect(sendUserMessageTool.config.function.parameters?.required).toEqual([
      "message",
    ]);
    // 平铺：它是一轮收尾的动作，藏进延迟池等于每次都多一次搜索往返。
    expect(sendUserMessageTool.defer).toBeUndefined();
    expect(sendUserMessageTool.searchHint).toBeTruthy();
  });

  it("描述里写明聚焦视图的契约（只有本工具的正文会被看见）", () => {
    const description = sendUserMessageTool.config.function.description;
    expect(description).toContain("focus view");
    expect(description).toContain("only sees the body of this tool");
    // 不能说成绝对不可见：普通视图里模型的正文照旧会显示。
    expect(description).toContain("in the normal view it is");
  });

  it("prompt / leanPrompt 都交代了「一轮一次、答复而不是过程」", () => {
    const prompt = sendUserMessageTool.prompt?.() ?? "";
    expect(prompt).toContain("once, at the end of the turn");
    expect(prompt).toContain("shown verbatim");
    expect(prompt).toContain("not a log");
    expect(sendUserMessageTool.leanPrompt).toContain("only text they see");
  });

  it("交付正文：data 原样带 message，content 只是回执不回显答案", async () => {
    const message = "## 结论\n\n把 `retry` 上限调到 3 就行了。";

    const result = await sendUserMessageTool.execute({ message }, context);

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ message });
    expect(result.content).toBe("Delivered to the user.");
    // 答案只走 data —— 回执里再写一遍，模型下一轮会读到自己两遍。
    expect(result.content).not.toContain("retry");
    expect(result.shortResult).toBe("## 结论");
  });

  it("去掉正文首尾空白再交付", async () => {
    const result = await sendUserMessageTool.execute(
      { message: "\n  答案在这里  \n" },
      context,
    );

    expect(result.data).toEqual({ message: "答案在这里" });
  });

  it("空正文 / 缺参数都判失败，且不带 data（宿主没有可渲染的东西）", async () => {
    for (const args of [{ message: "" }, { message: "   " }, {}]) {
      const result = await sendUserMessageTool.execute(args, context);
      expect(result.success).toBe(false);
      expect(result.error).toContain("message parameter is required");
      expect(result.data).toBeUndefined();
    }
  });

  it("非字符串的 message 按缺失处理，不猜 content 数组", async () => {
    const result = await sendUserMessageTool.execute({ message: 42 }, context);
    expect(result.success).toBe(false);
  });

  it("渲染器把 message 原样交出去（宿主拿它当答复正文）", () => {
    const message = "第一段\n\n第二段";
    expect(hasToolResultRenderer(SEND_USER_MESSAGE_TOOL_NAME)).toBe(true);
    expect(renderToolResultData(SEND_USER_MESSAGE_TOOL_NAME, { message })).toBe(
      message,
    );
  });

  it("落盘前的减重不动 message", () => {
    const data = { message: "答案" };
    expect(
      stripToolResultDataForStorage(SEND_USER_MESSAGE_TOOL_NAME, data),
    ).toEqual(data);
  });

  it("折叠摘要取第一行、压平空白、超长截断", () => {
    const format = sendUserMessageTool.formatCompactParams;
    expect(format?.({ message: "\n\n  结论是  这个  \n第二行" }, context)).toBe(
      "结论是 这个",
    );
    expect(format?.({}, context)).toBe("");
    expect(format?.({ message: "   \n  " }, context)).toBe("");
    const long = format?.({ message: "x".repeat(200) }, context) ?? "";
    expect(long).toHaveLength(80);
    expect(long.endsWith("…")).toBe(true);
  });
});
