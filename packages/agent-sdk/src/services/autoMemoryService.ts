import * as path from "node:path";
import { Container } from "../utils/container.js";
import { MessageManager } from "../managers/messageManager.js";
import { AIManager } from "../managers/aiManager.js";
import { MemoryService } from "./memory.js";
import { ConfigurationService } from "./configurationService.js";
import { logger } from "../utils/globalLogger.js";
import { isPathInside } from "../utils/pathSafety.js";
import { formatMemoryManifest, scanMemoryFiles } from "../utils/memoryIndex.js";
import { buildAutoMemoryExtractionPrompt } from "../prompts/autoMemoryExtraction.js";
import { POLL_TOOL_NAME, REPL_TOOL_NAME } from "../constants/tools.js";
import { isReplCoreToolsEnabled } from "./replAvailability.js";
import {
  READ_ONLY_COMMANDS,
  splitBashCommand,
  hasWriteRedirections,
  hasCommandSubstitution,
  hasProcessSubstitution,
  hasSedInPlace,
  isDangerousFind,
} from "../utils/bashParser.js";
import type { Message } from "../types/index.js";

/**
 * Soft budget for a caller that has to wait for the extraction before its
 * process exits (`--print`). Long enough for one fork run on a slow model,
 * short enough that a wedged request cannot hold the exit.
 */
export const AUTO_MEMORY_DRAIN_TIMEOUT_MS = 60_000;

/**
 * Message fed back to the extraction fork when the model requests a tool
 * outside the allowed set (Bash rm, MCP tools, Agent, out-of-dir writes...).
 */
const DENIED_TOOL_MESSAGE =
  "This tool call was denied during auto-memory extraction. Available tools: " +
  "Read, Grep, Glob, read-only Bash commands, and Write/Edit inside the " +
  "memory directory only. When the core tools are pooled, call them from a " +
  `REPL script instead (\`await tools.Write({ file_path, content })\`): the ` +
  "script is judged call by call, so the same rules apply inside it.";

/**
 * Service responsible for managing the auto-memory background agent lifecycle.
 * Extracts and updates persistent project-level memory from conversation history.
 */
export class AutoMemoryService {
  private lastMemoryMessageId: string | null = null;
  private turnsSinceLastExtraction: number = 0;
  private extractionInProgress: boolean = false;
  private pendingExtraction: Promise<void> | null = null;

  constructor(private container: Container) {}

  private get messageManager(): MessageManager {
    return this.container.get<MessageManager>("MessageManager")!;
  }

  private get aiManager(): AIManager {
    return this.container.get<AIManager>("AIManager")!;
  }

  private get memoryService(): MemoryService {
    return this.container.get<MemoryService>("MemoryService")!;
  }

  private get configurationService(): ConfigurationService {
    return this.container.get<ConfigurationService>("ConfigurationService")!;
  }

  /**
   * Called at the end of each conversation turn to trigger auto-memory extraction if needed.
   */
  async onTurnEnd(workdir: string): Promise<void> {
    if (!this.configurationService.resolveAutoMemoryEnabled()) {
      return;
    }

    this.turnsSinceLastExtraction++;

    const messages = this.messageManager.getMessages();
    if (messages.length === 0) return;

    // 1. Check if we should run based on throttling
    const frequency = this.configurationService.resolveAutoMemoryFrequency();
    if (this.turnsSinceLastExtraction < frequency) {
      return;
    }

    // 2. Check for mutual exclusion: skip if main agent manually updated memory in this turn
    const memoryDir = this.memoryService.getAutoMemoryDirectory(workdir);

    // Find messages since last extraction
    let startIndex = 0;
    if (this.lastMemoryMessageId) {
      startIndex =
        messages.findIndex((m) => m.id === this.lastMemoryMessageId) + 1;
      if (startIndex <= 0) startIndex = 0;
    }

    const recentMessages = messages.slice(startIndex);
    const hasManualMemoryWrite = recentMessages.some(
      (m) =>
        m.role === "assistant" &&
        m.blocks.some((b) => {
          if (
            b.type === "tool" &&
            (b.name === "Write" || b.name === "Edit") &&
            // Only a successful manual write counts as a manual update. A
            // denied/failed write didn't touch memory, so the extraction fork
            // must still run or the information is lost.
            b.success !== false
          ) {
            try {
              const params = b.parameters ? JSON.parse(b.parameters) : null;
              const filePath = params?.file_path || params?.path;
              if (filePath) {
                const absolutePath = path.isAbsolute(filePath)
                  ? filePath
                  : path.resolve(workdir, filePath);
                return isPathInside(absolutePath, memoryDir);
              }
            } catch {
              return false;
            }
          }
          return false;
        }),
    );

    if (hasManualMemoryWrite) {
      logger.debug(
        "Skipping auto-memory extraction: manual memory write detected in this turn.",
      );
      this.lastMemoryMessageId = messages[messages.length - 1].id || null;
      this.turnsSinceLastExtraction = 0;
      return;
    }

    // 3. Concurrency guard: if an extraction is already in flight, skip this
    // turn. turnsSinceLastExtraction is intentionally NOT reset so the next
    // eligible turn retriggers the extraction.
    if (this.extractionInProgress) {
      logger.debug(
        "Skipping auto-memory extraction: another extraction is still in progress.",
      );
      return;
    }

    // 4. Trigger the perfect-fork extraction fire-and-forget. The message
    // snapshot and new-message count are computed now; lastMemoryMessageId
    // advances at trigger time so the next extraction starts from a later
    // window even while this one runs.
    const lastExtractedIndex = this.lastMemoryMessageId
      ? messages.findIndex((m) => m.id === this.lastMemoryMessageId)
      : -1;
    const newMessageCount =
      lastExtractedIndex === -1
        ? messages.length
        : messages.length - 1 - lastExtractedIndex;

    this.turnsSinceLastExtraction = 0;
    this.lastMemoryMessageId = messages[messages.length - 1].id || null;
    this.extractionInProgress = true;
    const extraction = this.runExtraction(workdir, messages, newMessageCount)
      .catch((error) => {
        logger.error("Auto-memory extraction failed:", error);
      })
      .finally(() => {
        this.extractionInProgress = false;
        this.pendingExtraction = null;
      });
    this.pendingExtraction = extraction;
  }

  /**
   * Wait for an in-flight extraction to settle, with a soft budget.
   *
   * Only for a caller whose process is about to exit and therefore cannot let
   * the fork finish in the background: `--print` drains once before teardown
   * so the last turn's memories are not lost. Every other exit path — the
   * interactive CLI, the daemon, the desktop host, `--stdio` — does not drain
   * at all: the process keeps running, so the fork finishes on its own.
   *
   * Never throws and never rejects: a slow extraction is not a failure of the
   * caller's exit path. The timer is unref'd so waiting is never the reason the
   * event loop stays alive.
   */
  async drain(timeoutMs: number = AUTO_MEMORY_DRAIN_TIMEOUT_MS): Promise<void> {
    const pending = this.pendingExtraction;
    if (!pending) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Initialize and execute the extraction in a perfect fork: same system
   * prompt, tools, model, and message prefix as the main conversation, so the
   * prompt cache is reused. A tool gate confines the fork to read-only
   * inspection and memory-directory writes. Runs in-process; callers treat it
   * as fire-and-forget.
   */
  private async runExtraction(
    workdir: string,
    messages: Message[],
    newMessageCount: number,
  ): Promise<void> {
    const memoryDir = this.memoryService.getAutoMemoryDirectory(workdir);

    // Ensure memory directory exists before starting
    await this.memoryService.ensureAutoMemoryDirectory(workdir);

    // Prepare manifest of existing memory files: type tag, filename, timestamp
    // and description, so the fork can tell whether a memory already exists
    // without spending a turn on `ls`.
    const existingMemoriesManifest = formatMemoryManifest(
      await scanMemoryFiles(memoryDir),
    );

    const prompt = buildAutoMemoryExtractionPrompt(
      newMessageCount,
      existingMemoriesManifest,
      {
        // The fork declares what the main request declares, so the prompt has to
        // describe the same surface the model will find there — a flat "use the
        // Write tool" is a false instruction once the seven core tools are pooled.
        pooledCoreTools: isReplCoreToolsEnabled(workdir),
      },
    );

    await this.aiManager.runAutoMemoryFork(
      messages,
      `${prompt}\n\nThe memory directory for this project is: ${memoryDir}`,
      {
        maxTurns: 5, // Limit turns to prevent verification rabbit-holes
        canUseTool: (name, args) =>
          this.isAllowedForkTool(name, args, memoryDir, workdir),
        deniedToolMessage: DENIED_TOOL_MESSAGE,
      },
    );

    logger.debug("Auto-memory extraction completed.");
  }

  /**
   * Tool gate for the extraction fork: Read/Grep/Glob are always allowed;
   * Write/Edit only when the target path is inside the memory directory; Bash
   * only for read-only commands (aligned with the permission manager's
   * read-only bash classification). Everything else — Bash rm, MCP tools,
   * Agent, out-of-dir writes — is denied.
   *
   * `REPL` and `Poll` are allowed outright: they are the carriers, not
   * the operations. With core tools pooled (`enableReplCoreTools`) the fork's
   * declared tools *are* `REPL` plus the non-core ones, so refusing it would leave
   * the fork with nothing to run — the failure this gate exists to prevent.
   * The rules above then apply to each call the script makes
   * (`ToolContext.toolCallGate` is carried into them). Claude Code states the
   * same rule the same way: its memory-extraction gate returns allow for the
   * REPL (and poll) tool before judging anything by name or path
   * (`1341-36229B-HPr.js:365`).
   */
  private isAllowedForkTool(
    name: string,
    args: Record<string, unknown>,
    memoryDir: string,
    workdir: string,
  ): boolean {
    if (name === REPL_TOOL_NAME || name === POLL_TOOL_NAME) {
      return true;
    }

    if (name === "Read" || name === "Grep" || name === "Glob") {
      return true;
    }

    if (name === "Write" || name === "Edit") {
      const filePath = args.file_path ?? args.path;
      if (typeof filePath !== "string" || !filePath) return false;
      const absolutePath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(workdir, filePath);
      return isPathInside(absolutePath, memoryDir);
    }

    if (name === "Bash") {
      const command = typeof args.command === "string" ? args.command : "";
      return this.isReadOnlyBashCommand(command);
    }

    return false;
  }

  /**
   * A bash command is read-only when every part is a READ_ONLY_COMMANDS entry
   * without write redirections, command/process substitution, sed -i, or
   * dangerous find flags. Mirrors PermissionManager.isAutoAllowedPart.
   */
  private isReadOnlyBashCommand(command: string): boolean {
    if (!command.trim()) return false;
    if (hasWriteRedirections(command)) return false;
    if (hasCommandSubstitution(command)) return false;
    if (hasProcessSubstitution(command)) return false;
    if (hasSedInPlace(command)) return false;

    const parts = splitBashCommand(command);
    if (parts.length === 0) return false;

    return parts.every((part) => {
      const trimmed = part.trim();
      if (!trimmed) return true;
      const commandMatch = trimmed.match(/^(\w+)(\s+.*)?$/);
      if (!commandMatch) return false;
      const cmd = commandMatch[1];
      if (!READ_ONLY_COMMANDS.includes(cmd)) return false;
      if (cmd === "find" && isDangerousFind(part)) return false;
      return true;
    });
  }
}
