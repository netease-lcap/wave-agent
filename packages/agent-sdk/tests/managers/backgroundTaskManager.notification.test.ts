import { describe, it, expect, vi, beforeEach } from "vitest";
import { Container } from "../../src/utils/container.js";

const handlers = new Map<string, (arg?: number | Error) => void>();

vi.mock("child_process", () => ({
  spawn: vi.fn(() => {
    const child = {
      on: vi.fn((event: string, cb: (arg?: number | Error) => void) => {
        handlers.set(event, cb);
      }),
      off: vi.fn(),
      stdout: { on: vi.fn(), off: vi.fn() },
      stderr: { on: vi.fn(), off: vi.fn() },
      kill: vi.fn(),
      pid: 12345,
    };
    return child;
  }),
}));

// Mock fs. Both named exports (namespace-imported by backgroundTaskManager)
// and a default export (default-imported by shellResolver) are required —
// on a real win32 runner resolveShellPath() probes Git Bash via fs.existsSync.
vi.mock("fs", () => {
  const createWriteStream = vi.fn(() => ({
    writable: true,
    write: vi.fn(),
    end: vi.fn(),
    on: vi.fn(),
  }));
  const existsSync = vi.fn(() => false);
  return {
    createWriteStream,
    existsSync,
    default: { createWriteStream, existsSync },
  };
});

import { BackgroundTaskManager } from "../../src/managers/backgroundTaskManager.js";
import { MessageQueue } from "../../src/managers/messageQueue.js";

describe("BackgroundTaskManager - Message Queue", () => {
  let container: Container;
  let messageQueue: MessageQueue;
  let manager: BackgroundTaskManager;

  beforeEach(() => {
    handlers.clear();
    container = new Container();
    messageQueue = new MessageQueue();
    container.register("MessageQueue", messageQueue);

    manager = new BackgroundTaskManager(container, {
      workdir: "/test/workdir",
    });
  });

  it("should enqueue notification when shell task completes", () => {
    manager.startShell("echo hello");

    const exitHandler = handlers.get("exit");
    exitHandler?.(0);

    expect(messageQueue.hasNotifications()).toBe(true);
    const notifications = messageQueue.drainNotifications();
    expect(notifications.length).toBe(1);
    expect(notifications[0]).toContain("<task-id>");
    expect(notifications[0]).toContain("<status>completed</status>");
    expect(notifications[0]).toContain("<task-type>shell</task-type>");
  });

  it("should enqueue notification when shell task fails", () => {
    manager.startShell("false");

    const exitHandler = handlers.get("exit");
    exitHandler?.(1);

    expect(messageQueue.hasNotifications()).toBe(true);
    const notifications = messageQueue.drainNotifications();
    expect(notifications[0]).toContain("<status>failed</status>");
  });

  it("should enqueue notification on process error", () => {
    manager.startShell("echo test");

    const errorHandler = handlers.get("error");
    errorHandler?.(new Error("spawn error"));

    expect(messageQueue.hasNotifications()).toBe(true);
    const notifications = messageQueue.drainNotifications();
    expect(notifications[0]).toContain("<status>failed</status>");
    expect(notifications[0]).toContain("spawn error");
  });

  it("should NOT enqueue notification when task is killed", () => {
    manager.startShell("sleep 999");
    const tasks = manager.getAllTasks();
    const taskId = tasks[0].id;

    manager.stopTask(taskId);

    expect(messageQueue.hasNotifications()).toBe(false);
  });

  it("should run and complete a shell task when MessageQueue is not available", () => {
    const noNotifyContainer = new Container();
    const noNotifyManager = new BackgroundTaskManager(noNotifyContainer, {
      workdir: "/test/workdir",
    });

    noNotifyManager.startShell("echo test");
    expect(noNotifyManager.getAllTasks()).toHaveLength(1);

    handlers.get("exit")?.(0);

    expect(noNotifyManager.getAllTasks()[0].status).toBe("completed");
  });

  it("should handle task error without MessageQueue", () => {
    const noNotifyContainer = new Container();
    const noNotifyManager = new BackgroundTaskManager(noNotifyContainer, {
      workdir: "/test/workdir",
    });

    noNotifyManager.startShell("echo test");

    // Simulate process error - should not throw
    const errorHandler = handlers.get("error");
    errorHandler?.(new Error("spawn error"));

    const tasks = noNotifyManager.getAllTasks();
    expect(tasks[0].status).toBe("failed");
  });

  it("should handle task kill without MessageQueue", () => {
    const noNotifyContainer = new Container();
    const noNotifyManager = new BackgroundTaskManager(noNotifyContainer, {
      workdir: "/test/workdir",
    });

    noNotifyManager.startShell("sleep 999");
    const tasks = noNotifyManager.getAllTasks();
    const taskId = tasks[0].id;

    // Stop task - should not throw
    noNotifyManager.stopTask(taskId);

    const updatedTasks = noNotifyManager.getAllTasks();
    expect(updatedTasks[0].status).toBe("killed");
  });

  it("should NOT enqueue notification when killed task exits (race condition)", () => {
    // This tests the race condition: stopTask() sets status to "killed",
    // then the onExit handler fires from the SIGTERM signal.
    manager.startShell("sleep 999");
    const tasks = manager.getAllTasks();
    const taskId = tasks[0].id;

    // Stop the task (sets status to "killed", sends SIGTERM via onStop)
    manager.stopTask(taskId);

    expect(messageQueue.hasNotifications()).toBe(false);

    // Simulate onExit firing after SIGTERM — this should NOT enqueue a notification
    const exitHandler = handlers.get("exit");
    exitHandler?.(143); // SIGTERM exit code

    // Status should remain "killed", not be overwritten to "failed"
    expect(tasks[0].status).toBe("killed");
    // No notification should be enqueued
    expect(messageQueue.hasNotifications()).toBe(false);
  });

  it("tells the conversation when a subagent is stopped (its answer only comes by notification)", () => {
    manager.addTask({
      id: "agent-1",
      type: "subagent",
      status: "running",
      startTime: Date.now(),
      description: "把接口改成 JWT",
      stdout: "",
      stderr: "",
    });

    expect(manager.stopTask("agent-1")).toBe(true);

    // Both the completion and the failure branch skip themselves on a killed
    // task, so this is the only thing that reaches the parent
    // (spec core/background-task-notification 场景 5).
    const notifications = messageQueue.drainNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("<status>killed</status>");
    expect(notifications[0]).toContain("<task-type>agent</task-type>");
    expect(notifications[0]).toContain("把接口改成 JWT");
  });

  it("stays silent when the agent shuts down and stops everything", () => {
    manager.addTask({
      id: "agent-2",
      type: "subagent",
      status: "running",
      startTime: Date.now(),
      description: "跑一半的活",
      stdout: "",
      stderr: "",
    });

    manager.cleanup();

    // Shutdown is not someone stopping one task: reporting it would wake a
    // conversation that is itself going away.
    expect(messageQueue.hasNotifications()).toBe(false);
  });

  it("should preserve killed status when onExit fires after stopTask", () => {
    manager.startShell("sleep 999");
    const tasks = manager.getAllTasks();
    const taskId = tasks[0].id;

    manager.stopTask(taskId);
    expect(tasks[0].status).toBe("killed");

    // Exit handler fires with exit code 0 (e.g. SIGTERM caught as exit 0)
    const exitHandler = handlers.get("exit");
    exitHandler?.(0);

    // Status must remain "killed", not overwritten to "completed"
    expect(tasks[0].status).toBe("killed");
    expect(messageQueue.hasNotifications()).toBe(false);
  });
});
