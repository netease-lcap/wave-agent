import { useEffect, useReducer, useCallback, useRef } from "react";
import { Key } from "ink";
import {
  inputReducer,
  initialState,
  InputManagerCallbacks,
  FileSelectorItem,
  ESC_DOUBLE_PRESS_TIMEOUT_MS,
  btwOverlayActiveRef,
} from "../managers/inputReducer.js";
import { toAgentSelectorItems } from "../utils/agentSelector.js";
import {
  searchFiles as searchFilesUtil,
  PermissionMode,
  PromptEntry,
  PromptHistoryManager,
} from "wave-agent-sdk";
import * as handlers from "../managers/inputHandlers.js";
import { parseMcpIntent } from "../reducers/mcpManagerReducer.js";

export const useInputManager = (
  callbacks: Partial<InputManagerCallbacks> = {},
) => {
  const [state, dispatch] = useReducer(inputReducer, initialState);

  // Abort plumbing for the /btw side question: ABORT_BTW (set when the overlay
  // is dismissed while loading) aborts the in-flight onAskBtw call; the
  // dismissed ref suppresses the late SET_BTW_STATE dispatch / error logging.
  const btwAbortRef = useRef<AbortController | null>(null);
  const btwDismissedRef = useRef(false);

  const {
    onInputTextChange,
    onCursorPositionChange,
    onFileSelectorStateChange,
    onCommandSelectorStateChange,
    onHistorySearchStateChange,
    onBackgroundTaskManagerStateChange,
    onMcpManagerStateChange,
    onRewindManagerStateChange,
    onHelpStateChange,
    onStatusCommandStateChange,
    onPluginManagerStateChange,
    onModelSelectorStateChange,
    onImagesStateChange,
    onSendMessage,
    onHasSlashCommand,
    onAbortMessage,
    onBackgroundCurrentTask,
    onPermissionModeChange,
    onAskBtw,
    sessionId,
    workdir,
    logger,
    hasQueuedMessages: hasQueuedMessagesProp,
    onRecallQueuedMessage,
    subagentConfigurations,
    onClearMessages,
    onCompact,
    onReloadPlugins,
    onRenameSession,
    onBranchSession,
    onPlanCommand,
    onContextCommand,
    onToggleFocusView,
    onExportTranscript,
    isIdle: isIdleProp,
  } = callbacks;

  // Handle debounced file search. 子代理条目与文件结果一起下发（子代理是内存里
  // 的稳定集合，不参与防抖；文件搜索失败也只是没有文件，子代理照旧可选）。
  useEffect(() => {
    if (state.showFileSelector) {
      const debounceDelay =
        state.fileSearchQuery === ""
          ? 0
          : parseInt(process.env.FILE_SELECTOR_DEBOUNCE_MS || "300", 10);
      const timer = setTimeout(async () => {
        let fileItems: FileSelectorItem[] = [];
        try {
          fileItems = await searchFilesUtil(state.fileSearchQuery);
        } catch (error) {
          console.error("File search error:", error);
        }
        dispatch({
          type: "SET_FILTERED_FILES",
          payload: [
            ...toAgentSelectorItems(
              subagentConfigurations,
              state.fileSearchQuery,
            ),
            ...fileItems,
          ],
        });
      }, debounceDelay);
      return () => clearTimeout(timer);
    }
  }, [state.showFileSelector, state.fileSearchQuery, subagentConfigurations]);

  // Auto-expire the double-Esc clear pending flag after the timeout window
  // (aligned with Claude Code's useDoublePress timeout-based expiry).
  useEffect(() => {
    if (!state.escClearPending) return;
    const timer = setTimeout(() => {
      dispatch({ type: "RESET_ESC_CLEAR_PENDING" });
    }, ESC_DOUBLE_PRESS_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [state.escClearPending]);

  // Sync state changes with callbacks
  useEffect(() => {
    onInputTextChange?.(state.inputText);
  }, [state.inputText, onInputTextChange]);

  useEffect(() => {
    onCursorPositionChange?.(state.cursorPosition);
  }, [state.cursorPosition, onCursorPositionChange]);

  // Handle pending effects
  useEffect(() => {
    if (!state.pendingEffect) return;

    const effect = state.pendingEffect;
    dispatch({ type: "CLEAR_PENDING_EFFECT" });

    const runEffect = async () => {
      try {
        switch (effect.type) {
          case "SEND_MESSAGE":
            await onSendMessage?.(
              effect.content,
              effect.images,
              effect.longTextMap,
            );
            PromptHistoryManager.addEntry(
              effect.content,
              sessionId,
              effect.longTextMap,
              workdir,
            ).catch((err: unknown) => {
              logger?.error("Failed to save prompt history", err);
            });
            break;
          case "ABORT_MESSAGE":
            onAbortMessage?.();
            break;
          case "SAVE_PROMPT_HISTORY":
            PromptHistoryManager.addEntry(
              effect.content,
              sessionId,
              effect.longTextMap,
              workdir,
            ).catch((err: unknown) => {
              logger?.error("Failed to save prompt history", err);
            });
            break;
          case "BACKGROUND_CURRENT_TASK":
            onBackgroundCurrentTask?.();
            break;
          case "ASK_BTW": {
            const controller = new AbortController();
            btwAbortRef.current = controller;
            btwDismissedRef.current = false;
            try {
              const answer = await onAskBtw?.(
                effect.question,
                controller.signal,
                (delta: string) => {
                  // Stream partial answers into the overlay so the user sees
                  // the response grow in real time (same visual language as
                  // assistant text / thinking blocks) instead of a static
                  // "Answering" indicator. The callback hands over a delta, so
                  // this appends rather than replacing.
                  if (!btwDismissedRef.current) {
                    dispatch({
                      type: "APPEND_BTW_ANSWER",
                      payload: delta,
                    });
                  }
                },
              );
              if (!btwDismissedRef.current) {
                dispatch({
                  type: "SET_BTW_STATE",
                  payload: { answer, isLoading: false },
                });
              }
            } catch (error) {
              if (!btwDismissedRef.current) {
                console.error("Failed to ask side question:", error);
                dispatch({
                  type: "SET_BTW_STATE",
                  payload: {
                    answer:
                      "Error: Failed to get an answer for your side question.",
                    isLoading: false,
                  },
                });
              }
            }
            break;
          }
          case "ABORT_BTW":
            btwDismissedRef.current = true;
            btwAbortRef.current?.abort();
            btwAbortRef.current = null;
            break;
          case "PERMISSION_MODE_CHANGE":
            onPermissionModeChange?.(effect.mode);
            break;
          case "FETCH_HISTORY": {
            // 同 inputHandlers 里那条：只按当前会话取，不为两个字段读整份转录。
            const sessionIds = sessionId ? [sessionId] : undefined;

            const history = await PromptHistoryManager.getHistory({
              sessionId: sessionIds,
              workdir: workdir,
            });
            dispatch({ type: "SET_HISTORY_ENTRIES", payload: history });
            dispatch({ type: "NAVIGATE_HISTORY", payload: "up" });
            break;
          }
          case "PASTE_IMAGE":
            try {
              await handlers.handlePasteImage(dispatch);
            } catch (error) {
              console.warn("Failed to handle paste image:", error);
            }
            break;
          case "EXECUTE_COMMAND":
            if (onSendMessage && onHasSlashCommand?.(effect.command)) {
              // Agent-side commands read their arguments out of the message
              // text, so they have to travel with it — `/subtask <task>` and
              // plugin/custom commands are useless without them.
              const fullCommand =
                effect.args === undefined || effect.args === ""
                  ? `/${effect.command}`
                  : `/${effect.command} ${effect.args}`;
              try {
                await onSendMessage(fullCommand, undefined, {});
              } catch (error) {
                console.error("Failed to execute slash command:", error);
              }
            } else {
              // Internal command handling
              const command = effect.command;
              if (command === "tasks") {
                dispatch({
                  type: "SET_SHOW_BACKGROUND_TASK_MANAGER",
                  payload: true,
                });
              } else if (command === "mcp") {
                // `/mcp enable|disable [name]` / `/mcp reconnect <name>` carry an
                // intent to the panel; unreadable arguments just open it, the
                // way Claude Code falls through to the list (`mcp.tsx:63-84`).
                dispatch({
                  type: "SET_SHOW_MCP_MANAGER",
                  payload: true,
                  intent: parseMcpIntent(effect.args),
                });
              } else if (command === "agents") {
                dispatch({ type: "SET_SHOW_AGENTS_MANAGER", payload: true });
              } else if (command === "rewind") {
                dispatch({ type: "SET_SHOW_REWIND_MANAGER", payload: true });
              } else if (command === "resume") {
                dispatch({ type: "SET_SHOW_RESUME_SELECTOR", payload: true });
              } else if (command === "help") {
                dispatch({ type: "SET_SHOW_HELP", payload: true });
              } else if (command === "status") {
                dispatch({ type: "SET_SHOW_STATUS_COMMAND", payload: true });
              } else if (command === "login") {
                dispatch({ type: "SET_SHOW_LOGIN_COMMAND", payload: true });
              } else if (command === "logout") {
                dispatch({ type: "SET_SHOW_LOGIN_COMMAND", payload: true });
              } else if (command === "btw") {
                // Bare /btw executed via the command selector — show usage
                // (aligned with Claude Code's empty-args message).
                dispatch({
                  type: "SET_BTW_STATE",
                  payload: {
                    question: "",
                    isLoading: false,
                    answer: "Usage: /btw <your question>",
                  },
                });
              } else if (command === "plugin") {
                dispatch({ type: "SET_SHOW_PLUGIN_MANAGER", payload: true });
              } else if (command === "model") {
                dispatch({ type: "SET_SHOW_MODEL_SELECTOR", payload: true });
              } else if (command === "workflows") {
                // 与 `/tasks` 同一承载：独立工作流面板已删除（spec
                // multi-agent/workflow.md「工作流管理入口」）。
                dispatch({
                  type: "SET_SHOW_BACKGROUND_TASK_MANAGER",
                  payload: true,
                });
              } else if (command === "skills") {
                dispatch({ type: "SET_SHOW_SKILLS_MANAGER", payload: true });
              } else if (command === "hooks") {
                dispatch({ type: "SET_SHOW_HOOKS_MANAGER", payload: true });
              } else if (command === "clear") {
                await onClearMessages?.();
              } else if (command === "compact") {
                await onCompact?.(effect.args);
              } else if (command === "reload-plugins") {
                await onReloadPlugins?.();
              } else if (command === "rename") {
                await onRenameSession?.(effect.args);
              } else if (command === "branch") {
                await onBranchSession?.(effect.args);
              } else if (command === "remote-control") {
                dispatch({ type: "SET_SHOW_REMOTE_CONTROL", payload: true });
              } else if (command === "plan") {
                await onPlanCommand?.(effect.args);
              } else if (command === "context") {
                await onContextCommand?.();
              } else if (command === "export") {
                await onExportTranscript?.(effect.args);
              } else if (command === "focus") {
                onToggleFocusView?.(effect.args);
              }
            }
            break;
          case "RECALL_QUEUED_MESSAGE":
            onRecallQueuedMessage?.();
            break;
        }
      } catch (error) {
        console.error("Effect execution error:", error);
      }
    };

    void runEffect();
  }, [
    state.pendingEffect,
    onSendMessage,
    onAbortMessage,
    onBackgroundCurrentTask,
    onAskBtw,
    onPermissionModeChange,
    sessionId,
    workdir,
    logger,
    onHasSlashCommand,
    onRecallQueuedMessage,
    onClearMessages,
    onCompact,
    onReloadPlugins,
    onRenameSession,
    onBranchSession,
    onPlanCommand,
    onContextCommand,
    onToggleFocusView,
    onExportTranscript,
  ]);

  useEffect(() => {
    onFileSelectorStateChange?.(
      state.showFileSelector,
      state.filteredFiles,
      state.fileSearchQuery,
      state.atPosition,
    );
  }, [
    state.showFileSelector,
    state.filteredFiles,
    state.fileSearchQuery,
    state.atPosition,
    onFileSelectorStateChange,
  ]);

  useEffect(() => {
    onCommandSelectorStateChange?.(
      state.showCommandSelector,
      state.commandSearchQuery,
      state.slashPosition,
    );
  }, [
    state.showCommandSelector,
    state.commandSearchQuery,
    state.slashPosition,
    onCommandSelectorStateChange,
  ]);

  useEffect(() => {
    onHistorySearchStateChange?.(
      state.showHistorySearch,
      state.historySearchQuery,
    );
  }, [
    state.showHistorySearch,
    state.historySearchQuery,
    onHistorySearchStateChange,
  ]);

  useEffect(() => {
    onBackgroundTaskManagerStateChange?.(state.showBackgroundTaskManager);
  }, [state.showBackgroundTaskManager, onBackgroundTaskManagerStateChange]);

  useEffect(() => {
    onMcpManagerStateChange?.(state.showMcpManager);
  }, [state.showMcpManager, onMcpManagerStateChange]);

  useEffect(() => {
    onRewindManagerStateChange?.(state.showRewindManager);
  }, [state.showRewindManager, onRewindManagerStateChange]);

  useEffect(() => {
    onHelpStateChange?.(state.showHelp);
  }, [state.showHelp, onHelpStateChange]);

  useEffect(() => {
    onStatusCommandStateChange?.(state.showStatusCommand);
  }, [state.showStatusCommand, onStatusCommandStateChange]);

  useEffect(() => {
    onPluginManagerStateChange?.(state.showPluginManager);
  }, [state.showPluginManager, onPluginManagerStateChange]);

  useEffect(() => {
    onModelSelectorStateChange?.(state.showModelSelector);
  }, [state.showModelSelector, onModelSelectorStateChange]);

  useEffect(() => {
    onImagesStateChange?.(state.attachedImages);
  }, [state.attachedImages, onImagesStateChange]);

  // Keep the shared overlay-active flag in sync so App's Ctrl+C exit handler
  // can defer to the /btw overlay (ink runs ALL useInput handlers per keypress
  // with no propagation control).
  useEffect(() => {
    btwOverlayActiveRef.current =
      state.btwState.question !== "" || state.btwState.answer !== undefined;
  }, [state.btwState.question, state.btwState.answer]);

  // Methods
  const insertTextAtCursor = useCallback((text: string) => {
    dispatch({ type: "INSERT_TEXT", payload: text });
  }, []);

  const deleteCharAtCursor = useCallback(() => {
    dispatch({ type: "DELETE_CHAR" });
  }, []);

  const clearInput = useCallback(() => {
    dispatch({ type: "CLEAR_INPUT" });
  }, []);

  const moveCursorLeft = useCallback(() => {
    dispatch({ type: "MOVE_CURSOR", payload: -1 });
  }, []);

  const moveCursorRight = useCallback(() => {
    dispatch({ type: "MOVE_CURSOR", payload: 1 });
  }, []);

  const activateFileSelector = useCallback((position: number) => {
    dispatch({ type: "ACTIVATE_FILE_SELECTOR", payload: position });
  }, []);

  const handleFileSelect = useCallback((item: FileSelectorItem) => {
    dispatch({ type: "SELECT_FILE", payload: item });
  }, []);

  const handleCancelFileSelect = useCallback(() => {
    dispatch({ type: "CANCEL_FILE_SELECTOR" });
  }, []);

  const updateFileSearchQuery = useCallback((query: string) => {
    dispatch({ type: "SET_FILE_SEARCH_QUERY", payload: query });
  }, []);

  const checkForAtDeletion = useCallback(
    (cursorPos: number) => {
      // This is now largely handled inside HANDLE_KEY,
      // but kept for external calls if any.
      return handlers.checkForAtDeletion(state, dispatch, cursorPos);
    },
    [state],
  );

  const activateCommandSelector = useCallback((position: number) => {
    dispatch({ type: "ACTIVATE_COMMAND_SELECTOR", payload: position });
  }, []);

  const handleCommandSelect = useCallback((command: string) => {
    dispatch({ type: "SELECT_COMMAND", payload: command });
  }, []);

  const handleCommandInsert = useCallback((command: string) => {
    dispatch({ type: "INSERT_COMMAND", payload: command });
  }, []);

  const handleCancelCommandSelect = useCallback(() => {
    dispatch({ type: "CANCEL_COMMAND_SELECTOR" });
  }, []);

  const updateCommandSearchQuery = useCallback((query: string) => {
    dispatch({ type: "SET_COMMAND_SEARCH_QUERY", payload: query });
  }, []);

  const checkForSlashDeletion = useCallback(
    (cursorPos: number) => {
      return handlers.checkForSlashDeletion(state, dispatch, cursorPos);
    },
    [state],
  );

  const handleHistorySearchSelect = useCallback((entry: PromptEntry) => {
    dispatch({ type: "SELECT_HISTORY_ENTRY", payload: entry });
  }, []);

  const handleCancelHistorySearch = useCallback(() => {
    dispatch({ type: "CANCEL_HISTORY_SEARCH" });
  }, []);

  const processSelectorInput = useCallback(
    (char: string) => {
      handlers.processSelectorInput(state, dispatch, char);
    },
    [state],
  );

  const setInputText = useCallback((text: string) => {
    dispatch({ type: "SET_INPUT_TEXT", payload: text });
  }, []);

  const setCursorPosition = useCallback((position: number) => {
    dispatch({ type: "SET_CURSOR_POSITION", payload: position });
  }, []);

  const setShowBackgroundTaskManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_BACKGROUND_TASK_MANAGER", payload: show });
  }, []);

  const setShowMcpManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_MCP_MANAGER", payload: show });
  }, []);

  const setShowAgentsManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_AGENTS_MANAGER", payload: show });
  }, []);

  const setShowRewindManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_REWIND_MANAGER", payload: show });
  }, []);

  const setShowResumeSelector = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_RESUME_SELECTOR", payload: show });
  }, []);

  const setShowHelp = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_HELP", payload: show });
  }, []);

  const setShowStatusCommand = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_STATUS_COMMAND", payload: show });
  }, []);

  const setShowRemoteControl = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_REMOTE_CONTROL", payload: show });
  }, []);

  const setShowLoginCommand = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_LOGIN_COMMAND", payload: show });
  }, []);

  const setShowPluginManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_PLUGIN_MANAGER", payload: show });
  }, []);

  const setShowModelSelector = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_MODEL_SELECTOR", payload: show });
  }, []);

  const setShowSkillsManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_SKILLS_MANAGER", payload: show });
  }, []);

  const setShowHooksManager = useCallback((show: boolean) => {
    dispatch({ type: "SET_SHOW_HOOKS_MANAGER", payload: show });
  }, []);

  const setPermissionMode = useCallback(
    (mode: PermissionMode) => {
      dispatch({ type: "SET_PERMISSION_MODE", payload: mode });
      onPermissionModeChange?.(mode);
    },
    [onPermissionModeChange],
  );

  const setBtwState = useCallback(
    (payload: Partial<import("../managers/inputReducer.js").BtwState>) => {
      dispatch({ type: "SET_BTW_STATE", payload });
    },
    [],
  );

  const addImage = useCallback((imagePath: string, mimeType: string) => {
    dispatch({ type: "ADD_IMAGE", payload: { path: imagePath, mimeType } });
  }, []);

  const removeImage = useCallback((imageId: number) => {
    dispatch({ type: "REMOVE_IMAGE", payload: imageId });
  }, []);

  const clearImages = useCallback(() => {
    dispatch({ type: "CLEAR_IMAGES" });
  }, []);

  const handlePasteImage = useCallback(async () => {
    return await handlers.handlePasteImage(dispatch);
  }, []);

  const handlePasteInput = useCallback(
    (input: string) => {
      dispatch({
        type: "HANDLE_KEY",
        payload: {
          input,
          key: {} as Key,
          hasSlashCommand: (cmd) => !!onHasSlashCommand?.(cmd),
          hasQueuedMessages: hasQueuedMessagesProp ?? false,
          isIdle: isIdleProp ?? false,
        },
      });
    },
    [onHasSlashCommand, hasQueuedMessagesProp, isIdleProp],
  );

  const handleSubmit = useCallback(async () => {
    dispatch({
      type: "HANDLE_KEY",
      payload: {
        input: "",
        key: { return: true } as Key,
        hasSlashCommand: (cmd) => !!onHasSlashCommand?.(cmd),
        hasQueuedMessages: hasQueuedMessagesProp ?? false,
        isIdle: isIdleProp ?? false,
      },
    });
  }, [onHasSlashCommand, hasQueuedMessagesProp, isIdleProp]);

  const expandLongTextPlaceholders = useCallback(
    (text: string) => {
      return handlers.expandLongTextPlaceholders(text, state.longTextMap);
    },
    [state.longTextMap],
  );

  const clearLongTextMap = useCallback(() => {
    dispatch({ type: "CLEAR_LONG_TEXT_MAP" });
  }, []);

  // Pasted text is insert-only. ink delivers a bracketed paste as one string on
  // its own channel (`usePaste`), so a trailing newline inside it can never be
  // mistaken for Enter — going through HANDLE_KEY would submit instead, because
  // its coalesced-Enter branch fires on any chunk ending with a single \r.
  const insertPastedText = useCallback((text: string) => {
    if (text === "") {
      return;
    }
    // \r → \n normalizes CRLF terminals to the newline the input uses.
    dispatch({
      type: "INSERT_TEXT_WITH_PLACEHOLDER",
      payload: text.replace(/\r/g, "\n"),
    });
  }, []);

  const handleInput = useCallback(
    async (input: string, key: Key) => {
      dispatch({
        type: "HANDLE_KEY",
        payload: {
          input,
          key,
          hasSlashCommand: (cmd) => !!onHasSlashCommand?.(cmd),
          hasQueuedMessages: hasQueuedMessagesProp ?? false,
          isIdle: isIdleProp ?? false,
        },
      });
      return true;
    },
    [onHasSlashCommand, hasQueuedMessagesProp, isIdleProp],
  );

  return {
    // State
    inputText: state.inputText,
    cursorPosition: state.cursorPosition,
    showFileSelector: state.showFileSelector,
    filteredFiles: state.filteredFiles,
    fileSearchQuery: state.fileSearchQuery,
    isFileSearching: state.isFileSearching,
    atPosition: state.atPosition,
    showCommandSelector: state.showCommandSelector,
    commandSearchQuery: state.commandSearchQuery,
    slashPosition: state.slashPosition,
    showHistorySearch: state.showHistorySearch,
    historySearchQuery: state.historySearchQuery,
    showBackgroundTaskManager: state.showBackgroundTaskManager,
    showMcpManager: state.showMcpManager,
    mcpManagerIntent: state.mcpManagerIntent,
    showAgentsManager: state.showAgentsManager,
    showRewindManager: state.showRewindManager,
    showResumeSelector: state.showResumeSelector,
    showHelp: state.showHelp,
    showStatusCommand: state.showStatusCommand,
    showRemoteControl: state.showRemoteControl,
    showLoginCommand: state.showLoginCommand,
    showPluginManager: state.showPluginManager,
    showModelSelector: state.showModelSelector,
    showSkillsManager: state.showSkillsManager,
    showHooksManager: state.showHooksManager,
    permissionMode: state.permissionMode,
    attachedImages: state.attachedImages,
    btwState: state.btwState,
    escClearPending: state.escClearPending,
    isManagerReady: true,

    // Methods
    insertTextAtCursor,
    deleteCharAtCursor,
    clearInput,
    moveCursorLeft,
    moveCursorRight,

    // File selector
    activateFileSelector,
    handleFileSelect,
    handleCancelFileSelect,
    updateFileSearchQuery,
    checkForAtDeletion,

    // Command selector
    activateCommandSelector,
    handleCommandSelect,
    handleCommandInsert,
    handleCancelCommandSelect,
    updateCommandSearchQuery,
    checkForSlashDeletion,

    // History search
    handleHistorySearchSelect,
    handleCancelHistorySearch,

    // Special handling
    processSelectorInput,

    // Bash/MCP Manager
    setShowBackgroundTaskManager,
    setShowMcpManager,
    setShowAgentsManager,
    setShowRewindManager,
    setShowHelp,
    setShowStatusCommand,
    setShowRemoteControl,
    setShowLoginCommand,
    setShowPluginManager,
    setShowModelSelector,
    setShowResumeSelector,
    setShowSkillsManager,
    setShowHooksManager,
    setPermissionMode,
    setBtwState,

    // Image management
    addImage,
    removeImage,
    clearImages,
    handlePasteImage,

    // Paste and text handling
    handlePasteInput,
    insertPastedText,
    handleSubmit,
    expandLongTextPlaceholders,
    clearLongTextMap,

    // Main input handler
    handleInput,

    // Direct state setters
    setInputText,
    setCursorPosition,

    // Manager reference (for compatibility, though it's null now)
    manager: null,
  };
};
