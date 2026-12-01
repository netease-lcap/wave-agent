import { describe, it, expect, vi, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { Agent } from "@/agent.js";
import { SkillManager } from "@/managers/skillManager.js";
import { createMockToolManager } from "../helpers/mockFactories.js";
import type { ConfigurationService } from "@/services/configurationService.js";

// Mock the toolManager
const { instance: mockToolManagerInstance } = createMockToolManager();

vi.mock("@/managers/toolManager", () => ({
  ToolManager: vi.fn().mockImplementation(function () {
    return mockToolManagerInstance;
  }),
}));

// Mock logger
vi.mock("@/utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock memory manager
vi.mock("@/services/memoryManager", () => ({
  createMemoryManager: vi.fn().mockImplementation(function () {
    return {
      getUserMemoryContent: vi.fn().mockResolvedValue(""),
    };
  }),
}));

// Mock custom commands loader to avoid FS access
vi.mock("@/utils/customCommands", () => ({
  loadCustomSlashCommands: vi.fn().mockReturnValue([]),
}));

describe("Agent - additional directories", () => {
  let agent: Agent;
  const WORKDIR = "/tmp/test-add-dir";
  // A real directory outside the fake workdir: the command stats the path, so
  // the accept path needs one that exists without the test creating it.
  const EXISTING = os.tmpdir();
  const MISSING = path.join(os.tmpdir(), "wave-add-dir-missing-directory");

  afterEach(async () => {
    if (agent) {
      await agent.destroy();
    }
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function createAgent(options: Record<string, unknown> = {}) {
    agent = await Agent.create({
      apiKey: "test-key",
      workdir: WORKDIR,
      ...options,
    });
    // The fake workdir is a real path on the current drive, so a persist that
    // slips through writes settings.local.json the next run reads back as an
    // existing additional directory. Stub the write once, here.
    vi.spyOn(
      configurationServiceOf(agent),
      "addAdditionalDirectory",
    ).mockResolvedValue(undefined);
    return agent;
  }

  function configurationServiceOf(a: Agent): ConfigurationService {
    return (a as unknown as { configurationService: ConfigurationService })
      .configurationService;
  }

  it("should include AgentOptions additionalDirectories in getAdditionalDirectories", async () => {
    const a = await createAgent({
      additionalDirectories: ["/tmp/test-add-dir/config"],
    });

    expect(a.getAdditionalDirectories()).toContain(
      path.resolve("/tmp/test-add-dir/config"),
    );
  });

  it("should add a directory session-level via addAdditionalDirectory", async () => {
    const a = await createAgent();

    const result = await a.addAdditionalDirectory(EXISTING);

    expect(result).toEqual({
      resultType: "success",
      absolutePath: path.resolve(EXISTING),
    });
    expect(a.getAdditionalDirectories()).toContain(path.resolve(EXISTING));
  });

  it("should report a missing path instead of adding it", async () => {
    const a = await createAgent();
    const spy = vi.spyOn(configurationServiceOf(a), "addAdditionalDirectory");

    const result = await a.addAdditionalDirectory(MISSING, { remember: true });

    expect(result).toEqual({
      resultType: "pathNotFound",
      directoryPath: MISSING,
      absolutePath: path.resolve(MISSING),
    });
    expect(a.getAdditionalDirectories()).not.toContain(path.resolve(MISSING));
    expect(spy).not.toHaveBeenCalled();
  });

  it("should not persist when remember is false", async () => {
    const a = await createAgent();
    const spy = vi.spyOn(configurationServiceOf(a), "addAdditionalDirectory");

    await a.addAdditionalDirectory(EXISTING, { remember: false });

    expect(spy).not.toHaveBeenCalled();
    expect(a.getAdditionalDirectories()).toContain(path.resolve(EXISTING));
  });

  it("should persist via configurationService when remember is true", async () => {
    const a = await createAgent();
    // Stub the write: the real one would leave settings.local.json in the
    // fake workdir and the next case would read it back as an existing
    // additional directory.
    const spy = vi
      .spyOn(configurationServiceOf(a), "addAdditionalDirectory")
      .mockResolvedValue(undefined);

    await a.addAdditionalDirectory(EXISTING, { remember: true });

    expect(spy).toHaveBeenCalledWith(WORKDIR, path.resolve(EXISTING));
    expect(a.getAdditionalDirectories()).toContain(path.resolve(EXISTING));
  });

  function skillManagerOf(a: Agent): SkillManager {
    return (a as unknown as { skillManager: SkillManager }).skillManager;
  }

  it("should hand the new directory to the skill manager so its skills load now", async () => {
    const a = await createAgent();
    const rescan = vi.spyOn(skillManagerOf(a), "setAdditionalDirectories");

    await a.addAdditionalDirectory(EXISTING);

    expect(rescan).toHaveBeenCalledWith([path.resolve(EXISTING)]);
  });

  it("should not rescan skills when the directory is rejected", async () => {
    const a = await createAgent();
    const rescan = vi.spyOn(skillManagerOf(a), "setAdditionalDirectories");

    await a.addAdditionalDirectory(MISSING);

    expect(rescan).not.toHaveBeenCalled();
  });
});
