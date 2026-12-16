import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "path";
import { createHash } from "crypto";
import { writeTool } from "@/tools/writeTool.js";
import { TaskManager } from "@/services/taskManager.js";
import { readFile, writeFile, mkdir, stat } from "fs/promises";
import type { ToolContext } from "@/tools/types.js";
import type { MessageManager } from "@/managers/messageManager.js";
import { Container } from "@/utils/container.js";

// Write routes through the atomic writer. Forward it to the mocked
// fs/promises so the existing write-call assertions keep working; the atomic
// temp-file+rename mechanics are covered by atomicWrite.test.ts.
vi.mock("@/utils/atomicWrite.js", async () => {
  const fsp = await import("fs/promises");
  return {
    atomicWriteFile: vi.fn((filePath: string, data: string) =>
      fsp.writeFile(filePath, data, "utf-8"),
    ),
  };
});
import { atomicWriteFile } from "@/utils/atomicWrite.js";

const testContext: ToolContext = {
  workdir: "/test/workdir",
  taskManager: new TaskManager(new Container(), "test-session"),
};

// Mock fs/promises
vi.mock("fs/promises");

describe("writeTool", () => {
  let mockContext: ToolContext;

  beforeEach(() => {
    mockContext = {
      abortSignal: new AbortController().signal,
      workdir: "/test/workdir",
      taskManager: new TaskManager(new Container(), "test-session"),
      // Pre-populate readFileState so the staleness check has a baseline to
      // compare against. Keys are the *resolved* path (matches source's
      // resolvePath()). Individual tests override with an empty Map or
      // undefined to exercise the "never read in this session" path.
      readFileState: new Map([
        [
          path.resolve("/test/file.js"),
          { mtime: 1000, hash: "abc", source: "read" },
        ],
        [
          path.resolve("/test/existing.txt"),
          { mtime: 1000, hash: "abc", source: "read" },
        ],
        [
          path.resolve("/test/file.txt"),
          { mtime: 1000, hash: "abc", source: "read" },
        ],
      ]),
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Default stat mock returns mtime matching pre-populated readFileState.
    vi.mocked(stat).mockResolvedValue({
      mtime: { getTime: () => 1000 } as Date,
    } as unknown as Awaited<ReturnType<typeof stat>>);
    // afterEach's resetAllMocks wipes the factory implementation.
    vi.mocked(atomicWriteFile).mockImplementation(
      (filePath: string, data: string) => writeFile(filePath, data, "utf-8"),
    );
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("should have correct tool configuration", () => {
    expect(writeTool.name).toBe("Write");
    expect(writeTool.config.function.name).toBe("Write");
    expect(writeTool.config.function.description).toContain(
      "Writes a file to the local filesystem",
    );
    expect(writeTool.config.type).toBe("function");

    // Type guard to access function properties
    if (writeTool.config.type === "function") {
      expect(writeTool.config.function.name).toBe("Write");
      if (writeTool.config.function.parameters) {
        expect(writeTool.config.function.parameters.required).toEqual([
          "file_path",
          "content",
        ]);
      }
    }
  });

  it("should create new file successfully", async () => {
    const content = "console.log('Hello World');";

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/test/newfile.js",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      `File created successfully at: ${path.resolve("/test/newfile.js")}`,
    );
    expect(result.shortResult).toBe("File created");
    expect(result.filePath).toBe(path.resolve("/test/newfile.js"));

    expect(mkdir).toHaveBeenCalledWith(
      path.dirname(path.resolve("/test/newfile.js")),
      { recursive: true },
    );
    expect(writeFile).toHaveBeenCalledWith(
      path.resolve("/test/newfile.js"),
      content,
      "utf-8",
    );
  });

  it("should overwrite existing file successfully", async () => {
    const originalContent = "console.log('Hello');";
    const newContent = "console.log('Hello World');";

    vi.mocked(readFile).mockResolvedValue(originalContent);
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/test/file.js",
        content: newContent,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      `The file ${path.resolve("/test/file.js")} has been updated successfully.`,
    );
    expect(result.shortResult).toBe("File overwritten");
    expect(result.filePath).toBe(path.resolve("/test/file.js"));

    expect(readFile).toHaveBeenCalledWith(
      path.resolve("/test/file.js"),
      "utf-8",
    );
    // Routed through the atomic writer (temp file + rename).
    expect(atomicWriteFile).toHaveBeenCalledWith(
      path.resolve("/test/file.js"),
      newContent,
    );
    expect(writeFile).toHaveBeenCalledWith(
      path.resolve("/test/file.js"),
      newContent,
      "utf-8",
    );
  });

  it("carries structuredPatch only when it overwrites an existing file", async () => {
    // A new file's whole content is already the `content` parameter, so a diff
    // for it would be a second copy of the same text.
    vi.mocked(readFile).mockResolvedValue("old line\n");
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const overwrite = await writeTool.execute(
      { file_path: "/test/file.js", content: "new line\n" },
      mockContext,
    );
    const overwriteData = overwrite.data as {
      structuredPatch?: { lines: string[] }[];
    };
    expect(
      overwriteData.structuredPatch?.flatMap((hunk) => hunk.lines),
    ).toEqual(["-old line", "+new line"]);

    vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
    const created = await writeTool.execute(
      { file_path: "/test/brand-new.js", content: "hello" },
      mockContext,
    );
    expect(created.success).toBe(true);
    expect(created.data).not.toHaveProperty("structuredPatch");
  });

  it("should report failure when the atomic write rejects", async () => {
    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(atomicWriteFile).mockRejectedValueOnce(new Error("disk full"));

    const result = await writeTool.execute(
      { file_path: "/test/brand-new.js", content: "fresh" },
      { ...mockContext, readFileState: new Map() },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("disk full");
  });

  it("should handle file with same content", async () => {
    const content = "console.log('Hello World');";

    vi.mocked(readFile).mockResolvedValue(content);

    const result = await writeTool.execute(
      {
        file_path: "/test/file.js",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      `The file ${path.resolve("/test/file.js")} has been updated successfully.`,
    );
    expect(result.shortResult).toBe("No changes needed");
    // No diff result since file content is the same

    expect(writeFile).not.toHaveBeenCalled();
  });

  it("should fail when required parameters are missing", async () => {
    const result1 = await writeTool.execute(
      {
        content: "test content",
      },
      mockContext,
    );

    expect(result1.success).toBe(false);
    expect(result1.error).toContain("file_path parameter is required");

    const result2 = await writeTool.execute(
      {
        file_path: "/test/file.js",
      },
      mockContext,
    );

    expect(result2.success).toBe(false);
    expect(result2.error).toContain("content parameter is required");
  });

  it("should fail when file cannot be written", async () => {
    const content = "test content";

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockRejectedValue(new Error("Permission denied"));

    const result = await writeTool.execute(
      {
        file_path: "/test/file.js",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Failed to write file: Permission denied");
  });

  it("should work with absolute file paths", async () => {
    const content = "test content";

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/absolute/path/file.js",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(readFile).toHaveBeenCalledWith(
      path.resolve("/absolute/path/file.js"),
      "utf-8",
    );
    expect(writeFile).toHaveBeenCalledWith(
      path.resolve("/absolute/path/file.js"),
      content,
      "utf-8",
    );
    expect(mkdir).toHaveBeenCalledWith(
      path.dirname(path.resolve("/absolute/path/file.js")),
      { recursive: true },
    );
  });

  it("should handle directory creation gracefully when directory exists", async () => {
    const content = "test content";

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockRejectedValue(
      new Error("EEXIST: file already exists"),
    );
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/test/file.js",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      `File created successfully at: ${path.resolve("/test/file.js")}`,
    );
  });

  it("carries the line delta in data for the host's +N −M", async () => {
    const content = "line 1\nline 2\nline 3";

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/test/file.txt",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    // CC's outputSchema also carries `content` / `originalFile` /
    // `structuredPatch`; we persist none of them, so the shape stays this
    // small. `linesAdded` / `linesRemoved` are ours (CC has no counters): they
    // used to ride `metadata`, and the `wave.lines.changed` metric plus the
    // host's `+N −M` read them from `data` since issue #3055 阶段 2.
    expect(result.data).toEqual({
      type: "create",
      filePath: path.resolve("/test/file.txt"),
      linesAdded: 3,
      linesRemoved: 0,
    });
  });

  it("should handle empty content", async () => {
    const content = "";

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/test/empty.txt",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      `File created successfully at: ${path.resolve("/test/empty.txt")}`,
    );
  });

  it("should handle content with special characters", async () => {
    const content = 'Special chars: €, 中文, 🎉, \n\t"quotes"';

    vi.mocked(readFile).mockRejectedValue(new Error("File not found"));
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(writeFile).mockResolvedValue(undefined);

    const result = await writeTool.execute(
      {
        file_path: "/test/special.txt",
        content: content,
      },
      mockContext,
    );

    expect(result.success).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(
      path.resolve("/test/special.txt"),
      content,
      "utf-8",
    );
  });

  describe("formatCompactParams", () => {
    it("should format parameters correctly", () => {
      const params = {
        file_path: "/test/example.txt",
        content: "Hello\nWorld\nTest",
      };

      expect(writeTool.formatCompactParams).toBeDefined();
      const result = writeTool.formatCompactParams!(params, testContext);
      expect(result).toBe("/test/example.txt 3 lines, 16 chars");
    });

    it("should handle empty content", () => {
      const params = {
        file_path: "/test/empty.txt",
        content: "",
      };

      expect(writeTool.formatCompactParams).toBeDefined();
      const result = writeTool.formatCompactParams!(params, testContext);
      expect(result).toBe("/test/empty.txt");
    });

    it("should handle missing file_path", () => {
      const params = {
        content: "test content",
      };

      expect(writeTool.formatCompactParams).toBeDefined();
      const result = writeTool.formatCompactParams!(params, testContext);
      expect(result).toBe(" 1 lines, 12 chars");
    });

    it("should handle missing content", () => {
      const params = {
        file_path: "/test/file.txt",
      };

      expect(writeTool.formatCompactParams).toBeDefined();
      const result = writeTool.formatCompactParams!(params, testContext);
      expect(result).toBe("/test/file.txt");
    });
  });

  describe("Permissions", () => {
    it("should deny write if permission is denied", async () => {
      const mockPermissionManager = {
        createContext: vi.fn(),
        checkPermission: vi
          .fn()
          .mockResolvedValue({ behavior: "deny", message: "Write denied" }),
      };

      const result = await writeTool.execute(
        { file_path: "/test/file.txt", content: "test" },
        {
          ...mockContext,
          permissionManager:
            mockPermissionManager as unknown as ToolContext["permissionManager"],
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "Write operation denied by user, reason: Write denied",
      );
    });

    it("should not write when the call is aborted before approval lands", async () => {
      const controller = new AbortController();
      const mockPermissionManager = {
        createContext: vi.fn().mockReturnValue({}),
        checkPermission: vi.fn().mockImplementation(async () => {
          controller.abort();
          return { behavior: "allow" };
        }),
      };

      const result = await writeTool.execute(
        { file_path: "/test/file.txt", content: "test" },
        {
          ...mockContext,
          abortSignal: controller.signal,
          permissionManager:
            mockPermissionManager as unknown as ToolContext["permissionManager"],
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled before the file was written");
      expect(atomicWriteFile).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
    });

    it("should not write when the call is aborted while recording the snapshot", async () => {
      const controller = new AbortController();
      const mockReversionManager = {
        recordSnapshot: vi.fn().mockImplementation(async () => {
          controller.abort();
          return "snap-1";
        }),
        commitSnapshot: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(readFile).mockResolvedValue("old content");

      const result = await writeTool.execute(
        { file_path: "/test/existing.txt", content: "new content" },
        {
          ...mockContext,
          abortSignal: controller.signal,
          reversionManager:
            mockReversionManager as unknown as ToolContext["reversionManager"],
          messageId: "msg-1",
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled before the file was written");
      expect(atomicWriteFile).not.toHaveBeenCalled();
      expect(mockReversionManager.commitSnapshot).not.toHaveBeenCalled();
    });

    it("should handle permission check failure", async () => {
      const mockPermissionManager = {
        createContext: vi.fn().mockImplementation(() => {
          throw new Error("Check failed");
        }),
      };

      const result = await writeTool.execute(
        { file_path: "/test/file.txt", content: "test" },
        {
          ...mockContext,
          permissionManager:
            mockPermissionManager as unknown as ToolContext["permissionManager"],
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe("Permission check failed");
    });
  });

  describe("Reversion", () => {
    it("should record and commit snapshot for new file", async () => {
      const mockReversionManager = {
        recordSnapshot: vi.fn().mockResolvedValue("snap-1"),
        commitSnapshot: vi.fn().mockResolvedValue(undefined),
      };

      vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
      vi.mocked(writeFile).mockResolvedValue(undefined);

      const result = await writeTool.execute(
        { file_path: "/test/new.txt", content: "new content" },
        {
          ...mockContext,
          reversionManager:
            mockReversionManager as unknown as ToolContext["reversionManager"],
          messageId: "msg-1",
        },
      );

      expect(result.success).toBe(true);
      expect(mockReversionManager.recordSnapshot).toHaveBeenCalledWith(
        "msg-1",
        path.resolve("/test/new.txt"),
        "create",
      );
      expect(mockReversionManager.commitSnapshot).toHaveBeenCalledWith(
        "snap-1",
      );
    });

    it("should record and commit snapshot for existing file", async () => {
      const mockReversionManager = {
        recordSnapshot: vi.fn().mockResolvedValue("snap-2"),
        commitSnapshot: vi.fn().mockResolvedValue(undefined),
      };

      vi.mocked(readFile).mockResolvedValue("old content");
      vi.mocked(writeFile).mockResolvedValue(undefined);

      const result = await writeTool.execute(
        { file_path: "/test/existing.txt", content: "new content" },
        {
          ...mockContext,
          reversionManager:
            mockReversionManager as unknown as ToolContext["reversionManager"],
          messageId: "msg-2",
        },
      );

      expect(result.success).toBe(true);
      expect(mockReversionManager.recordSnapshot).toHaveBeenCalledWith(
        "msg-2",
        path.resolve("/test/existing.txt"),
        "modify",
      );
      expect(mockReversionManager.commitSnapshot).toHaveBeenCalledWith(
        "snap-2",
      );
    });
  });

  describe("Edge Cases", () => {
    it("should handle non-Error objects in catch block", async () => {
      vi.mocked(readFile).mockImplementation(() => {
        throw "String error";
      });

      await writeTool.execute(
        { file_path: "/test/file.txt", content: "test" },
        mockContext,
      );

      // The inner catch for readFile sets isExistingFile = false and continues
      // Then it tries to mkdir and writeFile.
      // To trigger the outer catch, we need something else to fail.
      vi.mocked(writeFile).mockImplementation(() => {
        throw "Write error";
      });

      const result2 = await writeTool.execute(
        { file_path: "/test/file.txt", content: "test" },
        mockContext,
      );

      expect(result2.success).toBe(false);
      expect(result2.error).toBe("Failed to write file: Write error");
    });

    it("should handle invalid content type", async () => {
      const result = await writeTool.execute(
        { file_path: "/test/file.txt", content: 123 },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "content parameter is required and must be a string",
      );
    });
  });

  describe("staleness", () => {
    it("should overwrite an existing file not read in this session", async () => {
      const originalContent = "old content";
      vi.mocked(readFile).mockResolvedValue(originalContent);

      const result = await writeTool.execute(
        { file_path: "/test/file.js", content: "new content" },
        { ...mockContext, readFileState: new Map() },
      );

      expect(result.success).toBe(true);
      expect(writeFile).toHaveBeenCalled();
    });

    it("should reject when existing file modified since read (content changed)", async () => {
      const originalContent = "modified externally";
      vi.mocked(readFile).mockResolvedValue(originalContent);
      vi.mocked(stat).mockResolvedValue({
        mtime: { getTime: () => 2000 } as Date,
      } as unknown as Awaited<ReturnType<typeof stat>>);

      const result = await writeTool.execute(
        { file_path: "/test/file.js", content: "new content" },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("unexpectedly modified since last read");
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("should pass when mtime changed but content unchanged (full read)", async () => {
      const originalContent = "unchanged content";
      const hash = createHash("sha256").update(originalContent).digest("hex");
      vi.mocked(readFile).mockResolvedValue(originalContent);
      vi.mocked(stat).mockResolvedValue({
        mtime: { getTime: () => 2000 } as Date,
      } as unknown as Awaited<ReturnType<typeof stat>>);
      vi.mocked(writeFile).mockResolvedValue(undefined);

      const result = await writeTool.execute(
        { file_path: "/test/file.js", content: "new content" },
        {
          ...mockContext,
          readFileState: new Map([
            [
              path.resolve("/test/file.js"),
              { mtime: 1000, hash, source: "read" },
            ],
          ]),
        },
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe(
        `The file ${path.resolve("/test/file.js")} has been updated successfully.`,
      );
      expect(writeFile).toHaveBeenCalledWith(
        path.resolve("/test/file.js"),
        "new content",
        "utf-8",
      );
    });

    it("should reject staleness for partial read even when content matches", async () => {
      const originalContent = "unchanged content";
      const hash = createHash("sha256").update(originalContent).digest("hex");
      vi.mocked(readFile).mockResolvedValue(originalContent);
      vi.mocked(stat).mockResolvedValue({
        mtime: { getTime: () => 2000 } as Date,
      } as unknown as Awaited<ReturnType<typeof stat>>);

      const result = await writeTool.execute(
        { file_path: "/test/file.js", content: "new content" },
        {
          ...mockContext,
          readFileState: new Map([
            [
              path.resolve("/test/file.js"),
              { mtime: 1000, hash, source: "read", offset: 1, limit: 10 },
            ],
          ]),
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("unexpectedly modified since last read");
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("should bypass checks for new file (does not exist yet)", async () => {
      vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
      vi.mocked(mkdir).mockResolvedValue(undefined);
      vi.mocked(writeFile).mockResolvedValue(undefined);

      const result = await writeTool.execute(
        { file_path: "/test/brand-new.js", content: "fresh" },
        { ...mockContext, readFileState: new Map() },
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("File created");
    });
  });

  describe("Subtree skill trigger", () => {
    it("records the file it is about to write, so its directory gets probed", async () => {
      const triggerSkillDiscovery = vi.fn();
      vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
      vi.mocked(mkdir).mockResolvedValue(undefined);
      vi.mocked(writeFile).mockResolvedValue(undefined);

      await writeTool.execute(
        { file_path: "/test/workdir/packages/api/x.ts", content: "x" },
        {
          ...mockContext,
          readFileState: new Map(),
          messageManager: {
            triggerFileRead: vi.fn(),
            triggerSkillDiscovery,
          } as unknown as MessageManager,
        },
      );

      // Work has reached that directory, so a `<dir>/.wave/skills` next to the
      // file becomes interesting.
      expect(triggerSkillDiscovery).toHaveBeenCalledWith(
        path.resolve("/test/workdir/packages/api/x.ts"),
      );
    });

    it("resolves a relative path before recording it", async () => {
      const triggerSkillDiscovery = vi.fn();
      vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
      vi.mocked(mkdir).mockResolvedValue(undefined);
      vi.mocked(writeFile).mockResolvedValue(undefined);

      await writeTool.execute(
        { file_path: "packages/api/x.ts", content: "x" },
        {
          ...mockContext,
          readFileState: new Map(),
          messageManager: {
            triggerFileRead: vi.fn(),
            triggerSkillDiscovery,
          } as unknown as MessageManager,
        },
      );

      expect(triggerSkillDiscovery).toHaveBeenCalledWith(
        path.resolve("/test/workdir/packages/api/x.ts"),
      );
    });
  });
});
