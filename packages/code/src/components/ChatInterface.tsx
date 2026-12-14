import React, { useState, useEffect, useCallback } from "react";
import { Box } from "ink";
import { useTerminalSize } from "../contexts/useTerminalSize.js";
import { authService } from "wave-agent-sdk";
import { MessageList } from "./MessageList.js";
import { projectFocusView } from "../utils/focusProjection.js";
import { estimateTurnStreamedTokens } from "../utils/streamedTokens.js";
import { InputBox } from "./InputBox.js";
import { LoadingIndicator } from "./LoadingIndicator.js";
import { TaskList } from "./TaskList.js";
import { QueuedMessageList } from "./QueuedMessageList.js";
import { ModSurface } from "./mods/ModSurface.js";
import { ConfirmationDetails } from "./ConfirmationDetails.js";
import { ConfirmationSelector } from "./ConfirmationSelector.js";

import { useChat } from "../contexts/useChat.js";

export const ChatInterface: React.FC = () => {
  const {
    messages,
    isLoading,
    isCommandRunning,
    isCompacting,
    compactionStream,
    sendMessage,
    abortMessage,
    mcpServers,
    connectMcpServer,
    disconnectMcpServer,
    reconnectMcpServer,
    setMcpServerEnabled,
    reauthorizeMcpServer,
    completeMcpAuthorization,
    clearMcpAuthorization,
    isExpanded,
    focusView,
    prefersReducedMotion,
    sessionId,
    latestTotalTokens,
    contextWindow,
    maxOutputTokens,
    slashCommands,
    hasSlashCommand,
    hooks,
    isConfirmationVisible,
    confirmingTool,
    handleConfirmationDecision,
    handleConfirmationCancel,
    version,
    workdir,
    remountKey,
    getGatewayConfig,
  } = useChat();

  const displayMessages = messages;

  // 进行态那枚 tokens 数的是「这一轮已经流出多少」（spec ui/focus-view.md
  // 场景 3）—— 不是上下文用量；上下文用量归右下角通知组件的百分比与远控页的
  // 上下文环。只有在一轮真在跑时才数：斜杠命令执行期间没有模型响应。一轮里
  // 模型会被请求多次，这个数接着累加、不归零（见 `estimateTurnStreamedTokens`）。
  // 这一段的起点：被后台任务完成的通知唤醒起来的是**新的一轮**
  // （spec core/background-task-notification.md 场景 9），只数唤醒之后的输出；
  // 通知在轮中注入时仍是同一轮（场景 8），数字接着累加。
  //
  // 起点由 SDK 打在开启新一段的那条注入行上（`Message.startsTurn`），不是靠消息
  // 形状或 loading 边沿猜：通知行是 `isMeta`，与记忆 / 技能列表那些注入行同形，
  // 而轮末注入重启就在同一次循环里、loading 全程为 `true`，根本没有边沿可看。
  // 倒着找，到这一轮自己的输入行就停：更早的段起点落在这一轮之前，结论与「没有
  // 段起点」相同（整轮累计，与 `estimateTurnStreamedTokens` 的循环边界一致），不必
  // 为它扫完整份转录 —— 每个流式帧都会重算这一次。
  const segmentStartedAt = (() => {
    for (let index = displayMessages.length - 1; index >= 0; index -= 1) {
      const message = displayMessages[index];
      if (message.role === "user" && !message.isMeta) return undefined;
      if (!message.startsTurn) continue;
      const startedAt = Date.parse(message.timestamp);
      return Number.isNaN(startedAt) ? undefined : startedAt;
    }
    return undefined;
  })();
  const streamedTokens = isLoading
    ? estimateTurnStreamedTokens(displayMessages, segmentStartedAt)
    : 0;

  // Focus view keeps every assistant text block and folds the process between
  // them into a line each. Ctrl+O ("expand") deliberately falls through to the
  // full view: that is the only way back to the process, so it must not be
  // folded. Projected here rather than inside MessageList because the
  // compaction override below needs the same projection.
  const projectedFocus =
    focusView && !isExpanded
      ? projectFocusView({
          // Meta messages never print, and a meta one must not split a round.
          messages: displayMessages.filter((message) => !message.isMeta),
          isStreaming: isLoading,
        })
      : undefined;
  // A compaction takes the state row over (`✻ Compacting` in
  // `LoadingIndicator`): the list's activity line steps aside with it, so the
  // screen keeps a single row for as long as the compaction runs.
  const focusProjection =
    projectedFocus && isCompacting
      ? { ...projectedFocus, live: {} }
      : projectedFocus;

  const { rows } = useTerminalSize();

  // Reserve terminal rows for the pending tool block in the message list and
  // the ConfirmationSelector, so the confirmation details stay within Ink's
  // incremental-rendering height. When dynamic output >= terminal rows, Ink
  // falls back to a fullscreen clear + redraw on every frame, which makes the
  // confirmation options flicker while navigating.
  const CONFIRMATION_UI_RESERVE = 14;
  const detailsMaxHeight = Math.max(rows - CONFIRMATION_UI_RESERVE, 1);

  // Compute whether the user has any usable auth/direct-API config,
  // so the welcome page can prompt /login when neither is present.
  // An SSO token counts as authenticated even if the access token is stale —
  // it refreshes lazily on the next API call (matching the claude-code CLI).
  const computeAuthState = useCallback((): boolean => {
    if (authService.getSSOToken()) return true;
    const gateway = getGatewayConfig();
    return Boolean(gateway.apiKey || gateway.baseURL);
  }, [getGatewayConfig]);

  const [hasAuth, setHasAuth] = useState<boolean>(computeAuthState);

  // Keep the /login hint in sync with auth state changes (login/logout).
  useEffect(() => {
    const unsubscribe = authService.onAuthChange(() => {
      setHasAuth(computeAuthState());
    });
    return unsubscribe;
  }, [computeAuthState]);

  const showLoginHint = !hasAuth;

  if (!sessionId) return null;

  return (
    <Box flexDirection="column">
      <MessageList
        key={remountKey}
        messages={displayMessages}
        isExpanded={isExpanded}
        version={version}
        workdir={workdir}
        focusProjection={focusProjection}
        prefersReducedMotion={prefersReducedMotion}
      />

      {!isConfirmationVisible && !isExpanded && (
        <>
          {(isLoading || isCommandRunning || isCompacting) && (
            <LoadingIndicator
              isLoading={isLoading}
              isCommandRunning={isCommandRunning}
              isCompacting={isCompacting}
              streamedTokens={streamedTokens}
              compactionStream={compactionStream}
              reducedMotion={prefersReducedMotion}
            />
          )}
          <TaskList />
          <QueuedMessageList />
          {/* 终端没有右栏：插件面板落在输入框上方，带紧贴输入框（spec「终端形态」）。 */}
          <ModSurface part="pane" />
          <ModSurface part="band" />
          <InputBox
            isLoading={isLoading}
            isCommandRunning={isCommandRunning}
            isCompacting={isCompacting}
            sendMessage={sendMessage}
            abortMessage={abortMessage}
            mcpServers={mcpServers}
            connectMcpServer={connectMcpServer}
            disconnectMcpServer={disconnectMcpServer}
            reconnectMcpServer={reconnectMcpServer}
            setMcpServerEnabled={setMcpServerEnabled}
            reauthorizeMcpServer={reauthorizeMcpServer}
            completeMcpAuthorization={completeMcpAuthorization}
            clearMcpAuthorization={clearMcpAuthorization}
            slashCommands={slashCommands}
            hasSlashCommand={hasSlashCommand}
            hooks={hooks}
            latestTotalTokens={latestTotalTokens}
            contextWindow={contextWindow}
            maxOutputTokens={maxOutputTokens}
            showLoginHint={showLoginHint}
          />
        </>
      )}

      {isConfirmationVisible && (
        <>
          <ConfirmationDetails
            toolName={confirmingTool!.name}
            toolInput={confirmingTool!.input}
            planContent={confirmingTool!.planContent}
            warning={confirmingTool!.warning}
            maxHeight={detailsMaxHeight}
          />
          <ConfirmationSelector
            toolName={confirmingTool!.name}
            toolInput={confirmingTool!.input}
            suggestedPrefix={confirmingTool!.suggestedPrefix}
            hidePersistentOption={confirmingTool!.hidePersistentOption}
            outsideSafeZoneDirectory={confirmingTool!.outsideSafeZoneDirectory}
            permissionMode={confirmingTool!.permissionMode}
            isExpanded={isExpanded}
            onDecision={handleConfirmationDecision}
            onCancel={handleConfirmationCancel}
          />
        </>
      )}
    </Box>
  );
};
