import { type ChildProcess, type SpawnOptions } from "child_process";
import { spawnHidden } from "../utils/execFileHidden.js";
import * as fs from "fs";
import * as path from "path";
import { BackgroundTask, BackgroundShell } from "../types/processes.js";
import { stripAnsiColors } from "../utils/stringUtils.js";
import { readTailTextSync } from "../utils/fileUtils.js";
import { killProcessTree } from "../utils/killProcessTree.js";
import { logger } from "../utils/globalLogger.js";
import { Container } from "../utils/container.js";
import { MessageQueue } from "./messageQueue.js";
import { taskNotificationToXml } from "../utils/notificationXml.js";
import { resolveShellPath } from "../utils/shellResolver.js";
import { resolveTempDir } from "../utils/tempDir.js";
import type { ConfigurationService } from "../services/configurationService.js";

export interface BackgroundTaskManagerCallbacks {
  onBackgroundTasksChange?: (tasks: BackgroundTask[]) => void;
}

export interface BackgroundTaskManagerOptions {
  callbacks?: BackgroundTaskManagerCallbacks;
  workdir: string;
}

export class BackgroundTaskManager {
  private tasks = new Map<string, BackgroundTask>();
  private nextId = 1;
  private callbacks: BackgroundTaskManagerCallbacks;
  private workdir: string;

  constructor(
    private container: Container,
    options: BackgroundTaskManagerOptions,
  ) {
    this.callbacks = options.callbacks || {};
    this.workdir = options.workdir;
  }

  /**
   * Merged env (OS env overlaid with this session's settings snapshot) for
   * background-task subprocesses, so settings `env` vars reach them without
   * polluting other sessions in one `wave --stdio` process.
   */
  private get sessionEnv(): Record<string, string> {
    return (
      this.container
        .get<ConfigurationService>("ConfigurationService")
        ?.getMergedEnv?.() ?? (process.env as Record<string, string>)
    );
  }

  /**
   * Fire the onBackgroundTasksChange callback so UI consumers refresh.
   * Public so other managers (e.g. WorkflowManager) can trigger a refresh
   * when their state changes without mutating a background task.
   */
  public notifyTasksChange(): void {
    this.callbacks.onBackgroundTasksChange?.(Array.from(this.tasks.values()));
  }

  public generateId(): string {
    return `task_${process.pid}_${this.nextId++}`;
  }

  /**
   * Stop handler shared by `startShell` and `adoptProcess`.
   *
   * Terminates the task's whole process tree rather than just the shell. The two
   * shells reach that by different means, and the difference starts in
   * `startShell` below — the `options.shell` branch (`:195-199`, taken by
   * PowerShell, whose own argv it must use) passes the provider's flag through,
   * while the default bash branch (`:200-204`) hardcodes `detached: true`. The
   * providers decide those flags (`utils/shell/bashProvider.ts:50` true;
   * `utils/shell/powershellProvider.ts:114` false on purpose — a detached Windows
   * PowerShell 5.1 child never runs its `-Command` at all):
   *
   * - bash: the child leads its own process group on POSIX, so the group can be
   *   signalled as a unit.
   * - PowerShell: `detached: false`, so there is no group to signal and the tree
   *   is walked through the parent/child relation instead.
   * - `adoptProcess` (a foreground command moved to the background) adds no
   *   third case: it takes over a child one of these two providers spawned, so
   *   the same two shapes apply.
   *
   * On Windows the tree is walked either way: `taskkill /T` follows parent/child
   * (issue #2742 — killing only bash.exe left `npm → node` grandchildren running
   * as orphans). Graceful first, forced after 1s; on Windows both phases are the
   * same force kill and the retry reports "not-found".
   */
  private createStopHandler(
    child: ChildProcess,
    logStream: fs.WriteStream,
  ): () => void {
    return () => {
      try {
        logStream.end();
        const pid = child.pid;
        if (!pid) {
          // Spawn failed before reporting a pid: nothing to walk.
          child.kill("SIGTERM");
          return;
        }

        void killProcessTree(pid, "SIGTERM").then((outcome) => {
          if (outcome !== "failed") return;
          // The tree kill could not signal the group at all — fall back to
          // taking the direct child down, as the old code path did.
          logger.error(
            `Failed to terminate the process tree of pid ${pid}; killing the shell only`,
          );
          try {
            child.kill("SIGTERM");
          } catch (error: unknown) {
            logger.error("Failed to kill child process:", error);
          }
        });

        // Deliberately *not* unref'd: the most common caller is `cleanup()`
        // during `Agent.destroy()`, i.e. the process is on its way out. An
        // unref'd timer does not keep the event loop alive, so the forced kill
        // would never fire and a shell that ignored SIGTERM would outlive its
        // parent as an orphan. One extra second of lifetime is cheap.
        setTimeout(() => {
          if (child.killed) return;
          void killProcessTree(pid, "SIGKILL").then((outcome) => {
            if (outcome !== "failed" || child.killed) return;
            try {
              child.kill("SIGKILL");
            } catch (error: unknown) {
              logger.error("Failed to force kill child process:", error);
            }
          });
        }, 1000);
      } catch (error: unknown) {
        logger.error("Error stopping background task:", error);
        try {
          child.kill("SIGTERM");
        } catch {
          // Nothing left to do — the task is being dropped either way.
        }
      }
    };
  }

  public addTask(task: BackgroundTask): void {
    this.tasks.set(task.id, task);
    this.notifyTasksChange();
  }

  public getTask(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  public getAllTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values());
  }

  public startShell(
    command: string,
    timeout?: number,
    cwd?: string,
    options?: {
      env?: Record<string, string>;
      onExit?: () => void;
      /**
       * What the task reports as its command when the string that runs is not
       * what the model wrote — the bash prologue (code page, shell snapshot,
       * search shadows) or PowerShell's encoding statement. The shell still
       * gets `command`; this only decides what the task list, the stop message
       * and the model are shown.
       */
      displayCommand?: string;
      /**
       * How to start the shell, when the default — `shell: <bash path>` — is
       * not what this shell needs. PowerShell has to be started with its own
       * argv (`-NoProfile -NonInteractive -NoLogo -Command <command>`): handing
       * its binary to spawn's `shell` option gives it cmd.exe's `/d /s /c`
       * instead, which Windows PowerShell 5.1 answers with no output and exit
       * code 0.
       */
      shell?: { file: string; args: string[]; detached: boolean };
    },
  ): { id: string; child: ChildProcess; detach: () => void } {
    const id = this.generateId();
    const startTime = Date.now();

    // fd0 is /dev/null (see bashTool): a background command that reads stdin
    // would otherwise sit there forever holding a pipe nobody writes to.
    const spawnOptions: SpawnOptions = {
      stdio: ["ignore", "pipe", "pipe"],
      // `spawnHidden` forces `windowsHide: true`. In combination with a
      // detached child that key is a no-op on Windows — CREATE_NO_WINDOW is
      // ignored whenever DETACHED_PROCESS is set — so it only ever matters for
      // the non-detached PowerShell branch, which is exactly where it is
      // needed.
      cwd: cwd ?? this.workdir,
      env: {
        ...process.env,
        ...this.sessionEnv,
        ...options?.env,
      },
    };
    // Whether this shell leads its own process group. Only then is its pid
    // usable as a pgid — the PowerShell branch shares ours, and recording that
    // id would make the reaper signal the host.
    const detached = options?.shell ? options.shell.detached : true;
    const child = options?.shell
      ? spawnHidden(options.shell.file, options.shell.args, {
          ...spawnOptions,
          detached,
        })
      : spawnHidden(command, {
          ...spawnOptions,
          shell: resolveShellPath() ?? true,
          detached,
        });

    if (options?.onExit) {
      const onExit = options.onExit;
      child.once("exit", () => {
        try {
          onExit();
        } catch {
          // Cleanup is best-effort; a failure here must not disturb task state.
        }
      });
    }

    // Create log file
    const logPath = path.join(resolveTempDir(), `wave-task-${id}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: "w" });
    // A failed open/write of the log file (e.g. EBUSY on Windows when a stale
    // handle from a previous run still locks the temp file) must not surface as
    // an uncaught stream error — the log is best-effort side output and the
    // task itself keeps running regardless.
    logStream.on("error", (error: Error) => {
      logger.warn(`Failed to write background task log ${logPath}:`, error);
    });

    const shell: BackgroundShell = {
      id,
      type: "shell",
      process: child,
      command: options?.displayCommand ?? command,
      startTime,
      status: "running",
      stdout: "",
      stderr: "",
      outputPath: logPath,
      onStop: this.createStopHandler(child, logStream),
    };

    this.tasks.set(id, shell);
    this.notifyTasksChange();

    // Set up timeout if specified
    let timeoutHandle: NodeJS.Timeout | undefined;
    if (timeout && timeout > 0) {
      timeoutHandle = setTimeout(() => {
        if (shell.status === "running") {
          const timeoutMsg = "\n\nCommand timed out";
          shell.stderr += timeoutMsg;
          if (logStream.writable) {
            logStream.write(timeoutMsg);
          }
          this.stopTask(id);
        }
      }, timeout);
    }

    // ANSI 转义序列原样保留（命令输出、日志文件、交给宿主的文本都是同一份带
    // 色原文，颜色由 UI 渲染；见 specs/core/bash-tools.md「ANSI 颜色代码」）。
    // UTF-8 with no guessing: the shell the command runs in has its console
    // code page set to 65001 first (Windows, see `bashProvider`), so a native
    // program's localized text is already encoded as UTF-8 here.
    const onStdout = (data: Buffer | string) => {
      const chunk = data.toString();
      shell.stdout += chunk;
      if (logStream.writable) {
        logStream.write(chunk);
      }
      this.notifyTasksChange();
    };

    const onStderr = (data: Buffer | string) => {
      const chunk = data.toString();
      shell.stderr += chunk;
      if (logStream.writable) {
        logStream.write(chunk);
      }
      this.notifyTasksChange();
    };

    const onExit = (code: number | null) => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      // Whatever this background shell left behind (`nohup … &` inside the
      // command, or simply exiting after starting something) is still in its
      // process group. Record it so destroy() reaps it — `cleanup()` only walks
      // tasks that are still `running`, so a shell landing on `completed` here
      // would otherwise never be looked at again. No signal: staying alive is
      // the point of a background command.
      if (this.container.has("ShellProcessReaper")) {
        this.container
          .get<
            import("./shellProcessReaper.js").ShellProcessReaper
          >("ShellProcessReaper")
          ?.noteExitedShell({
            pgid: child.pid,
            detached,
            originId: id,
            command,
          });
      }
      if (logStream.writable) {
        logStream.end();
      }
      const wasKilled = shell.status === "killed";
      if (!wasKilled) {
        shell.status = code === 0 ? "completed" : "failed";
      }
      shell.exitCode = code ?? 0;
      shell.endTime = Date.now();
      shell.runtime = shell.endTime - startTime;
      this.notifyTasksChange();

      // Skip notification if task was manually killed (user/agent-initiated stop)
      if (!wasKilled) {
        const messageQueue = this.container.has("MessageQueue")
          ? this.container.get<MessageQueue>("MessageQueue")
          : undefined;
        if (messageQueue) {
          const statusStr = shell.status;
          const summary = `Command "${command}" ${statusStr} with exit code ${code ?? 0}`;
          messageQueue.enqueueNotification(
            `<task-notification>\n<task-id>${id}</task-id>\n<task-type>shell</task-type>\n<output-file>${logPath}</output-file>\n<status>${statusStr}</status>\n<summary>${summary}</summary>\n</task-notification>`,
          );
        }
      }
    };

    const onError = (error: Error) => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      const stripped = `\nProcess error: ${stripAnsiColors(error.message)}`;
      shell.status = "failed";
      shell.stderr += stripped;
      if (logStream.writable) {
        logStream.write(stripped);
        logStream.end();
      }
      shell.exitCode = 1;
      shell.endTime = Date.now();
      shell.runtime = shell.endTime - startTime;
      this.notifyTasksChange();

      // Enqueue error notification
      const messageQueue = this.container.has("MessageQueue")
        ? this.container.get<MessageQueue>("MessageQueue")
        : undefined;
      if (messageQueue) {
        const summary = `Command "${command}" failed with error: ${stripAnsiColors(error.message)}`;
        messageQueue.enqueueNotification(
          `<task-notification>\n<task-id>${id}</task-id>\n<task-type>shell</task-type>\n<output-file>${logPath}</output-file>\n<status>failed</status>\n<summary>${summary}</summary>\n</task-notification>`,
        );
      }
    };

    // 走 Node 自带的流式解码器：一个汉字被两次 pipe 读切开时保持完整。
    // 逐 chunk `toString()` 会在每个读边界落一个 U+FFFD（实测 100 KB 中文
    // 输出里 3 个）；可选调用是因为 child_process 的测试桩只实现了 `on`。
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("exit", onExit);
    child.on("error", onError);

    const detach = () => {
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      logStream.end();
      this.tasks.delete(id);
      this.notifyTasksChange();
    };

    return { id, child, detach };
  }

  public adoptProcess(
    child: ChildProcess,
    command: string,
    initialStdout: string = "",
    initialStderr: string = "",
  ): string {
    const id = this.generateId();
    const startTime = Date.now();

    // Create log file
    const logPath = path.join(resolveTempDir(), `wave-task-${id}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: "w" });
    // Same best-effort handling as startShell: a locked temp file (EBUSY on
    // Windows) must not become an uncaught stream error.
    logStream.on("error", (error: Error) => {
      logger.warn(`Failed to write background task log ${logPath}:`, error);
    });

    // Write initial output to log file
    if (initialStdout) {
      logStream.write(initialStdout);
    }
    if (initialStderr) {
      logStream.write(initialStderr);
    }

    const shell: BackgroundShell = {
      id,
      type: "shell",
      process: child,
      command,
      startTime,
      status: "running",
      stdout: initialStdout,
      stderr: initialStderr,
      outputPath: logPath,
      onStop: this.createStopHandler(child, logStream),
    };

    this.tasks.set(id, shell);
    this.notifyTasksChange();

    // 走 Node 自带的流式解码器：一个汉字被两次 pipe 读切开时保持完整。
    // 逐 chunk `toString()` 会在每个读边界落一个 U+FFFD（实测 100 KB 中文
    // 输出里 3 个）；可选调用是因为 child_process 的测试桩只实现了 `on`。
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");

    child.stdout?.on("data", (data) => {
      const chunk = data.toString();
      shell.stdout += chunk;
      if (logStream.writable) {
        logStream.write(chunk);
      }
      this.notifyTasksChange();
    });

    child.stderr?.on("data", (data) => {
      const chunk = data.toString();
      shell.stderr += chunk;
      if (logStream.writable) {
        logStream.write(chunk);
      }
      this.notifyTasksChange();
    });

    child.on("exit", (code) => {
      if (logStream.writable) {
        logStream.end();
      }
      const wasKilled = shell.status === "killed";
      if (!wasKilled) {
        shell.status = code === 0 ? "completed" : "failed";
      }
      shell.exitCode = code ?? 0;
      shell.endTime = Date.now();
      shell.runtime = shell.endTime - startTime;
      this.notifyTasksChange();

      // Skip notification if task was manually killed (user/agent-initiated stop)
      if (!wasKilled) {
        const messageQueue = this.container.has("MessageQueue")
          ? this.container.get<MessageQueue>("MessageQueue")
          : undefined;
        if (messageQueue) {
          const statusStr = shell.status;
          const summary = `Command "${command}" ${statusStr} with exit code ${code ?? 0}`;
          messageQueue.enqueueNotification(
            `<task-notification>\n<task-id>${id}</task-id>\n<task-type>shell</task-type>\n<output-file>${logPath}</output-file>\n<status>${statusStr}</status>\n<summary>${summary}</summary>\n</task-notification>`,
          );
        }
      }
    });

    child.on("error", (error) => {
      const stripped = `\nProcess error: ${stripAnsiColors(error.message)}`;
      shell.status = "failed";
      shell.stderr += stripped;
      if (logStream.writable) {
        logStream.write(stripped);
        logStream.end();
      }
      shell.exitCode = 1;
      shell.endTime = Date.now();
      shell.runtime = shell.endTime - startTime;
      this.notifyTasksChange();

      // Enqueue error notification
      const messageQueue = this.container.has("MessageQueue")
        ? this.container.get<MessageQueue>("MessageQueue")
        : undefined;
      if (messageQueue) {
        const summary = `Command "${command}" failed with error: ${stripAnsiColors(error.message)}`;
        messageQueue.enqueueNotification(
          `<task-notification>\n<task-id>${id}</task-id>\n<task-type>shell</task-type>\n<output-file>${logPath}</output-file>\n<status>failed</status>\n<summary>${summary}</summary>\n</task-notification>`,
        );
      }
    });

    return id;
  }

  public getOutput(
    id: string,
    filter?: string,
  ): {
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
    type: string;
    exitCode?: number;
  } | null {
    const task = this.tasks.get(id);
    if (!task) {
      return null;
    }

    let stdout = task.stdout;
    let stderr = task.stderr;

    // A running agent task keeps its tool-call log in `outputPath` while
    // `stdout` stays empty until the terminal snapshot fills it (see
    // SubagentManager) — so /tasks shows an empty output block for the whole
    // run. Fall back to the log file tail to surface live progress.
    //
    // Only when the in-memory buffer is empty, and only while running: shell
    // tasks accumulate stdout chunk by chunk (that buffer is authoritative and
    // identical to the file), so reading the file on top of it would duplicate
    // the text; once a task reaches a terminal state the snapshot already
    // carries the final output.
    if (!stdout && task.status === "running" && task.outputPath) {
      stdout = readTailTextSync(task.outputPath);
    }

    // Apply regex filter if provided
    if (filter) {
      try {
        const regex = new RegExp(filter);
        stdout = stdout
          .split("\n")
          .filter((line) => regex.test(line))
          .join("\n");
        stderr = stderr
          .split("\n")
          .filter((line) => regex.test(line))
          .join("\n");
      } catch (error) {
        logger.warn(`Invalid filter regex: ${filter}`, error);
      }
    }

    return {
      stdout,
      stderr,
      status: task.status,
      outputPath: task.outputPath,
      type: task.type,
      exitCode: task.exitCode,
    };
  }

  /**
   * Set by `cleanup()`: those stops are the agent shutting down, not someone
   * stopping one task, so they must not report anything to the conversation.
   */
  private shuttingDown = false;

  public stopTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") {
      return false;
    }

    if (task.onStop) {
      try {
        const result = task.onStop();
        if (result instanceof Promise) {
          result.catch((error) => {
            logger.error("Error in background task onStop callback:", error);
          });
        }
      } catch (error) {
        logger.error("Error in background task onStop callback:", error);
      }
    }

    // If it's a subagent task, we should also notify the subagent manager to cleanup
    // However, to avoid circular dependency, we rely on the onStop callback
    // which is already set to instance.aiManager.abortAIMessage()
    // The subagentManager.cleanupInstance will be called by the tool or by status change.

    task.status = "killed";
    task.endTime = Date.now();
    task.runtime = task.endTime - task.startTime;

    // A subagent is the one kind whose result exists nowhere else: its answer
    // reaches the conversation through the completion notification, and both
    // that branch and the failure branch skip themselves on a `killed` task.
    // Without this line the parent waits forever for a result that will never
    // arrive (spec core/background-task-notification 场景 5).
    if (task.type === "subagent" && !this.shuttingDown) {
      const messageQueue = this.container.has("MessageQueue")
        ? this.container.get<MessageQueue>("MessageQueue")
        : undefined;
      messageQueue?.enqueueNotification(
        taskNotificationToXml({
          type: "task_notification",
          taskId: id,
          taskType: "agent",
          status: "killed",
          summary: `Agent task "${task.description ?? id}" was stopped by the user`,
        }),
      );
    }

    this.notifyTasksChange();

    return true;
  }

  public cleanup(): void {
    this.shuttingDown = true;
    // Kill all running tasks
    for (const [id, task] of this.tasks) {
      if (task.status === "running") {
        this.stopTask(id);
      }
    }
    this.tasks.clear();
    this.notifyTasksChange();
  }
}
