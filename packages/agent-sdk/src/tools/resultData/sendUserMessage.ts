/**
 * `SendUserMessage` 的 `data` 形状与 `data → 文本` 渲染器（spec `ui/focus-view-cli.md`）。
 *
 * `message` 是**给用户看的那段答复正文**（markdown）：模型经工具交付，宿主整段
 * 渲染成「回答」，不显示成工具行、不带参数与调用细节（spec 场景 6）。所以这里
 * 没有任何包装、标题或计数 —— 渲染结果就是原文本身。
 *
 * 为什么渲染器直接返回原文、而工具的 `content` 只是一句回执：
 * `renderToolResultData` 的输出现场既是模型侧那份 `tool_result`，**也是**
 * `ToolBlock.result`。CLI 的聚焦视图读 `result`（工具正文就在那里），所以答复
 * 正文只有落在这条路径上，宿主不必认识 `data` 就能原样打印它。代价是如实记下来
 * 的：交付过的答复会在下一次请求里作为 tool_result 回灌一次。
 */

export interface SendUserMessageResultData {
  /** 面向用户的答复正文（markdown），原样渲染。 */
  message: string;
}

export function renderSendUserMessageResultData(
  data: SendUserMessageResultData,
): string {
  return data.message;
}
