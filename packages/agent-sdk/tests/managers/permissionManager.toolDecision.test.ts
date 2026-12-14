import { describe, it, expect, vi } from "vitest";
import {
  PermissionManager,
  type PermissionManagerOptions,
} from "../../src/managers/permissionManager.js";
import { Container } from "../../src/utils/container.js";
import type {
  PermissionDecision,
  PermissionMode,
} from "../../src/types/permissions.js";
import type { ModManager } from "../../src/managers/modManager.js";

/**
 * The verdict a call asked for, handed to the call's own telemetry record.
 *
 * A built-in tool asks for permission from inside its own `execute`, so
 * `ToolManager` never sees the answer — but `decision_source` / `decision_type`
 * on `tool_result` have to say who said no. `checkPermission` parks the verdict
 * under the `tool_use` id and `takePermissionDecision` takes it back out.
 */

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function createManager(options: PermissionManagerOptions = {}) {
  const container = new Container();
  container.register("ModManager", {
    notifyMods: vi.fn(),
  } as unknown as ModManager);
  return new PermissionManager(container, options);
}

function ask(
  manager: PermissionManager,
  toolCallId: string | undefined,
  decision: PermissionDecision["behavior"],
  mode: PermissionMode = "default",
) {
  return manager.checkPermission(
    manager.createContext(
      "Bash",
      mode,
      (async () => ({ behavior: decision })) as unknown as Parameters<
        PermissionManager["createContext"]
      >[2],
      { command: "rm -rf /" },
      toolCallId,
    ),
  );
}

describe("the permission verdict kept for a tool call", () => {
  it("hands the allow to the call that asked, then forgets it", async () => {
    const manager = createManager();

    const decision = await ask(manager, "call-1", "allow");

    expect(decision.behavior).toBe("allow");
    expect(manager.takePermissionDecision("call-1")).toMatchObject({
      decision: "accept",
    });
    // Taken, not read: a second record for the same id must not see it again.
    expect(manager.takePermissionDecision("call-1")).toBeUndefined();
  });

  it("says who refused", async () => {
    const manager = createManager();

    const decision = await ask(manager, "call-1", "deny");

    expect(decision.behavior).toBe("deny");
    expect(manager.takePermissionDecision("call-1")).toMatchObject({
      decision: "reject",
      source: "user_reject",
    });
  });

  it("keeps nothing for a check that names no call", async () => {
    const manager = createManager();

    await ask(manager, undefined, "allow");

    expect(manager.takePermissionDecision("")).toBeUndefined();
  });

  it("drops the oldest verdict instead of growing without bound", async () => {
    const manager = createManager();

    for (let i = 0; i < 65; i += 1) {
      await ask(manager, `call-${i}`, "allow");
    }

    // Nobody took them (a tool that asks outside `execute` never gets read), so
    // the table is capped rather than left to grow for the whole session.
    expect(manager.takePermissionDecision("call-0")).toBeUndefined();
    expect(manager.takePermissionDecision("call-64")).toBeDefined();
  });
});
