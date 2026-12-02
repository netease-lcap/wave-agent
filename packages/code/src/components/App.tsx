import React, { useState, useCallback } from "react";
import { useInput } from "ink";
import { ChatInterface } from "./ChatInterface.js";
import { ChatProvider } from "../contexts/useChat.js";
import { AppProvider } from "../contexts/useAppConfig.js";
import { TerminalSizeProvider } from "../contexts/useTerminalSize.js";
import { WorktreeExitPrompt } from "./WorktreeExitPrompt.js";
import { useExitSignals } from "../hooks/useExitSignals.js";
import { assessWorktreeSessionChanges } from "../utils/worktree.js";
import { BaseAppProps } from "../types.js";
import { btwOverlayActiveRef } from "../managers/inputReducer.js";

interface AppProps extends BaseAppProps {
  restoreSessionId?: string;
  continueLastSession?: boolean;
  onExit: (shouldRemove: boolean) => void;
}

interface AppWithProvidersProps extends BaseAppProps {
  onExit: (shouldRemove: boolean) => void;
}

/** Wraps ChatInterface with worktree exit handling. */
const ChatWithExitPrompt: React.FC<{
  worktreeSession: NonNullable<BaseAppProps["worktreeSession"]>;
  onExit: (shouldRemove: boolean) => void;
}> = ({ worktreeSession, onExit }) => {
  const [isExiting, setIsExiting] = useState(false);
  const [worktreeStatus, setWorktreeStatus] = useState<{
    hasUncommittedChanges: boolean;
    hasNewCommits: boolean;
  } | null>(null);

  const handleSignal = useCallback(async () => {
    // "Did this session leave anything behind?" — uncommitted files, plus
    // commits it made on top of the HEAD the worktree started from. Asking how
    // far the branch is from the default branch instead (what this used to do)
    // says "yes" for a clean worktree that never did anything.
    const { hasUncommittedChanges: hasChanges, hasNewCommits: hasCommits } =
      await assessWorktreeSessionChanges(worktreeSession);

    if (hasChanges || hasCommits) {
      setWorktreeStatus({
        hasUncommittedChanges: hasChanges,
        hasNewCommits: hasCommits,
      });
      setIsExiting(true);
    } else {
      onExit(true);
    }
  }, [worktreeSession, onExit]);

  useInput((input, key) => {
    // While the /btw overlay is up it owns the keys; Ctrl+C must not quit
    if (btwOverlayActiveRef.current) return;
    if (input === "c" && key.ctrl) {
      void handleSignal();
    }
  });

  // Terminal close / outside kill: the worktree prompt still applies, because
  // the same uncommitted-changes check has to run for an exit nobody typed.
  useExitSignals(() => {
    void handleSignal();
  });

  if (isExiting && worktreeStatus) {
    return (
      <WorktreeExitPrompt
        name={worktreeSession.name}
        path={worktreeSession.path}
        hasUncommittedChanges={worktreeStatus.hasUncommittedChanges}
        hasNewCommits={worktreeStatus.hasNewCommits}
        onKeep={() => onExit(false)}
        onRemove={() => onExit(true)}
        onCancel={() => setIsExiting(false)}
      />
    );
  }

  return <ChatInterface />;
};

const AppWithProviders: React.FC<AppWithProvidersProps> = ({
  bypassPermissions,
  permissionMode,
  pluginDirs,
  additionalDirectories,
  skillsSources,
  tools,
  allowedTools,
  disallowedTools,
  worktreeSession,
  workdir,
  originalCwd,
  version,
  model,
  mcpServers,
  onClearOutput,
  onExit,
}) => {
  // Handle Ctrl-C for non-worktree sessions (immediate exit)
  // Ink runs terminal in raw mode, so Ctrl+C arrives as useInput event, not SIGINT
  useInput((input, key) => {
    // While the /btw overlay is up it owns the keys; Ctrl+C must not quit
    if (btwOverlayActiveRef.current) return;
    if (!worktreeSession && input === "c" && key.ctrl) {
      onExit(false);
      return true;
    }
  });

  // An outside kill or a terminal close never reaches `useInput` — it arrives
  // as a signal, or on macOS as nothing at all. With a worktree, the prompt
  // component owns that handler (it has uncommitted changes to check first), so
  // this registration stays out of the way.
  useExitSignals(() => onExit(false), !worktreeSession);

  if (worktreeSession) {
    return (
      <ChatProvider
        bypassPermissions={bypassPermissions}
        permissionMode={permissionMode}
        pluginDirs={pluginDirs}
        additionalDirectories={additionalDirectories}
        skillsSources={skillsSources}
        tools={tools}
        allowedTools={allowedTools}
        disallowedTools={disallowedTools}
        workdir={workdir}
        worktreeSession={worktreeSession}
        originalCwd={originalCwd}
        version={version}
        model={model}
        mcpServers={mcpServers}
        onClearOutput={onClearOutput}
      >
        <ChatWithExitPrompt worktreeSession={worktreeSession} onExit={onExit} />
      </ChatProvider>
    );
  }

  return (
    <ChatProvider
      bypassPermissions={bypassPermissions}
      permissionMode={permissionMode}
      pluginDirs={pluginDirs}
      additionalDirectories={additionalDirectories}
      skillsSources={skillsSources}
      tools={tools}
      allowedTools={allowedTools}
      disallowedTools={disallowedTools}
      workdir={workdir}
      worktreeSession={worktreeSession}
      originalCwd={originalCwd}
      version={version}
      model={model}
      mcpServers={mcpServers}
      onClearOutput={onClearOutput}
    >
      <ChatInterface />
    </ChatProvider>
  );
};

export const App: React.FC<AppProps> = ({
  restoreSessionId,
  continueLastSession,
  bypassPermissions,
  permissionMode,
  pluginDirs,
  additionalDirectories,
  skillsSources,
  tools,
  allowedTools,
  disallowedTools,
  worktreeSession,
  workdir,
  originalCwd,
  version,
  model,
  mcpServers,
  onClearOutput,
  onExit,
}) => {
  return (
    <TerminalSizeProvider>
      <AppProvider
        restoreSessionId={restoreSessionId}
        continueLastSession={continueLastSession}
      >
        <AppWithProviders
          bypassPermissions={bypassPermissions}
          permissionMode={permissionMode}
          pluginDirs={pluginDirs}
          additionalDirectories={additionalDirectories}
          skillsSources={skillsSources}
          tools={tools}
          allowedTools={allowedTools}
          disallowedTools={disallowedTools}
          worktreeSession={worktreeSession}
          workdir={workdir}
          originalCwd={originalCwd}
          version={version}
          model={model}
          mcpServers={mcpServers}
          onClearOutput={onClearOutput}
          onExit={onExit}
        />
      </AppProvider>
    </TerminalSizeProvider>
  );
};
