import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readTool } from "@/tools/readTool.js";
import { TaskManager } from "@/services/taskManager.js";
import { readFile, stat } from "fs/promises";
import type { ToolContext } from "@/tools/types.js";
import type { MessageManager } from "@/managers/messageManager.js";
import { Container } from "@/utils/container.js";

// Mock fs/promises
vi.mock("fs/promises", () => ({
  readFile: vi.fn(),
  stat: vi.fn(),
}));

// Mock messageOperations for image conversion
vi.mock("@/utils/messageOperations.js", () => ({
  convertImageToBase64: vi.fn(),
}));

// Get mocked function
import { convertImageToBase64 } from "@/utils/messageOperations.js";

// Mock path utilities
vi.mock("@/utils/path.js", () => ({
  resolvePath: vi.fn((path: string, workdir: string) =>
    path.startsWith("/") ? path : `${workdir}/${path}`,
  ),
  getDisplayPath: vi.fn((path: string) => path),
}));

// Mock file format utilities
vi.mock("@/utils/fileFormat.js", () => ({
  isBinaryDocument: vi.fn(() => false),
  getBinaryDocumentError: vi.fn(() => "Binary document error"),
}));

const testContext: ToolContext = {
  workdir: "/test/workdir",
  taskManager: new TaskManager(new Container(), "test-session"),
};

// Mock file contents for different test scenarios
const mockFiles: Record<string, string> = {
  "/test/workdir/small.txt": `Line 1
Line 2
Line 3
Line 4
Line 5`,
  "/test/workdir/medium.txt": Array.from(
    { length: 50 },
    (_, i) => `Line ${i + 1}`,
  ).join("\n"),
  "/test/workdir/large.txt": Array.from(
    { length: 3000 },
    (_, i) => `Line ${i + 1}`,
  ).join("\n"),
  "/test/workdir/empty.txt": "",
  "/test/workdir/unicode.txt": `Hello 世界
Emoji: 🚀 🌟 ✨
Multi-byte: café naïve résumé`,
  "/test/workdir/subdir/nested.txt": "Nested file content",
  "/test/workdir/mixed-endings.txt": "Line 1\r\nLine 2\nLine 3\r\n",
  "/test/workdir/test.bmp": "BMP content that should be processed as text",
  "/test/workdir/special-chars.txt": "Normal text\x00\x01\x02More text",
};

const mockReadFile = vi.mocked(readFile);
const mockStat = vi.mocked(stat);

describe("readTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Setup default mock behavior
    mockReadFile.mockImplementation(async (path: unknown) => {
      const pathStr = path as string;
      if (mockFiles[pathStr] !== undefined) {
        return mockFiles[pathStr];
      }
      throw new Error(`ENOENT: no such file or directory, open '${pathStr}'`);
    });

    mockStat.mockImplementation(async (path: unknown) => {
      const pathStr = path as string;
      if (mockFiles[pathStr] !== undefined) {
        return {
          size: Buffer.byteLength(mockFiles[pathStr]),
          mtime: { getTime: () => 1000 },
        } as unknown as Awaited<ReturnType<typeof stat>>;
      }
      // Default for other files used in tests
      return {
        size: 1024,
        mtime: { getTime: () => 1000 },
      } as unknown as Awaited<ReturnType<typeof stat>>;
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("should be properly configured", () => {
    expect(readTool.name).toBe("Read");
    expect(readTool.config.type).toBe("function");
    if (
      readTool.config.type === "function" &&
      readTool.config.function.parameters
    ) {
      expect(readTool.config.function.name).toBe("Read");
      expect(readTool.config.function.description).toBe(
        "Read a file from the local filesystem.",
      );
      expect(readTool.config.function.parameters.required).toEqual([
        "file_path",
      ]);
    }
  });

  it("should read small file completely", async () => {
    const filePath = "/test/workdir/small.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("1\tLine 1");
    expect(result.content).toContain("2\tLine 2");
    expect(result.content).toContain("5\tLine 5");
    expect(result.shortResult).toBe("Read 5 lines");
    expect(result.data).toEqual({
      type: "text",
      file: {
        filePath,
        content: mockFiles[filePath],
        numLines: 5,
        startLine: 1,
        totalLines: 5,
      },
    });
  });

  it("should read file with absolute path", async () => {
    const filePath = "/test/workdir/small.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("Line 1");
    expect(result.content).toContain("Line 5");
  });

  it("should read file with offset", async () => {
    const filePath = "/test/workdir/medium.txt";
    const result = await readTool.execute(
      {
        file_path: filePath,
        offset: 10,
        limit: 5,
      },
      testContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain("10\tLine 10");
    expect(result.content).toContain("14\tLine 14");
    expect(result.content).not.toContain("Line 9");
    expect(result.content).not.toContain("Line 15");
    // No header and no tail notice: the body is line numbers + content only.
    expect(result.content.split("\n")[0]).toBe("10\tLine 10");
  });

  it("should read file with limit", async () => {
    const filePath = "/test/workdir/medium.txt";
    const result = await readTool.execute(
      {
        file_path: filePath,
        limit: 10,
      },
      testContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain("1\tLine 1");
    expect(result.content).toContain("10\tLine 10");
    expect(result.content).not.toContain("Line 11");
  });

  it("should handle empty file", async () => {
    const filePath = "/test/workdir/empty.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
    );
    expect(result.shortResult).toBe("Empty file");
  });

  it("should handle unicode content", async () => {
    const filePath = "/test/workdir/unicode.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("Hello 世界");
    expect(result.content).toContain("🚀 🌟 ✨");
    expect(result.content).toContain("café naïve résumé");
  });

  it("should limit to 2000 lines by default for large files", async () => {
    const filePath = "/test/workdir/large.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("1\tLine 1");
    expect(result.content).toContain("2000\tLine 2000");
    expect(result.content).not.toContain("Line 2001");
    expect(result.shortResult).toBe("Read 2000 lines");
  });

  it("should read from specific offset in large file", async () => {
    const filePath = "/test/workdir/large.txt";
    const result = await readTool.execute(
      {
        file_path: filePath,
        offset: 2500,
        limit: 100,
      },
      testContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain("2500\tLine 2500");
    expect(result.content).toContain("2599\tLine 2599");
  });

  it("should handle relative paths", async () => {
    const result = await readTool.execute(
      {
        file_path: "small.txt",
      },
      {
        workdir: "/test/workdir",
        taskManager: new TaskManager(new Container(), "test-session"),
      },
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain("Line 1");
  });

  it("should handle nested file paths", async () => {
    const filePath = "/test/workdir/subdir/nested.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("Nested file content");
  });

  it("should return error for non-existent file", async () => {
    const filePath = "/test/workdir/non-existent.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Failed to read file");
  });

  it("should return error for missing file_path parameter", async () => {
    const result = await readTool.execute({}, testContext);

    expect(result.success).toBe(false);
    expect(result.error).toContain("file_path parameter is required");
  });

  it("should return error for invalid file_path type", async () => {
    const result = await readTool.execute({ file_path: 123 }, testContext);

    expect(result.success).toBe(false);
    expect(result.error).toContain(
      "file_path parameter is required and must be a string",
    );
  });

  it("warns instead of erroring when the offset is past the end", async () => {
    const filePath = "/test/workdir/small.txt";
    const result = await readTool.execute(
      {
        file_path: filePath,
        offset: 100, // Exceeds file line count
      },
      testContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe(
      "<system-reminder>Warning: the file exists but is shorter than the provided offset (100). The file has 5 lines.</system-reminder>",
    );
  });

  it("should adjust end line if it exceeds file length", async () => {
    const filePath = "/test/workdir/small.txt";
    const result = await readTool.execute(
      {
        file_path: filePath,
        offset: 3,
        limit: 10, // Exceeds file line count
      },
      testContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe("3\tLine 3\n4\tLine 4\n5\tLine 5");
  });

  it("should format compact parameters correctly", () => {
    const params1 = { file_path: "/path/to/file.txt" };
    expect(readTool.formatCompactParams?.(params1, testContext)).toBe(
      "/path/to/file.txt",
    );

    const params2 = {
      file_path: "/path/to/file.txt",
      offset: 10,
      limit: 20,
    };
    expect(readTool.formatCompactParams?.(params2, testContext)).toBe(
      "/path/to/file.txt 10:20",
    );

    const params3 = {
      file_path: "/path/to/file.txt",
      offset: 5,
    };
    expect(readTool.formatCompactParams?.(params3, testContext)).toBe(
      "/path/to/file.txt 5:2000",
    );

    const params4 = {
      file_path: "/path/to/file.txt",
      limit: 50,
    };
    expect(readTool.formatCompactParams?.(params4, testContext)).toBe(
      "/path/to/file.txt 1:50",
    );
  });

  it("should handle files with different line endings", async () => {
    const filePath = "/test/workdir/mixed-endings.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("Line 1");
    expect(result.content).toContain("Line 2");
    expect(result.content).toContain("Line 3");
  });

  it("should show proper line numbering with gaps", async () => {
    const filePath = "/test/workdir/medium.txt";
    const result = await readTool.execute(
      {
        file_path: filePath,
        offset: 45,
        limit: 10,
      },
      testContext,
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain("45\tLine 45");
    expect(result.content).toContain("50\tLine 50");
    // Ensure line number format is correctly aligned
    expect(result.content).toMatch(/^\d+\t/m);
  });

  it("should handle binary-like content gracefully", async () => {
    const filePath = "/test/workdir/special-chars.txt";
    const result = await readTool.execute({ file_path: filePath }, testContext);

    expect(result.success).toBe(true);
    expect(result.content).toContain("Normal text");
    expect(result.content).toContain("More text");
  });

  // Image processing tests
  describe("Image Processing", () => {
    beforeEach(() => {
      // Mock image file stats
      vi.mocked(stat).mockImplementation(async (path) => {
        if (typeof path === "string" && path.includes("large-image")) {
          return { size: 25 * 1024 * 1024 } as unknown as Awaited<
            ReturnType<typeof stat>
          >; // 25MB - exceeds limit
        }
        return { size: 100 * 1024 } as unknown as Awaited<
          ReturnType<typeof stat>
        >; // 100KB - within limit
      });
    });

    it("should process PNG image files and return base64 data", async () => {
      const pngPath = "/test/workdir/test-image.png";
      const mockBase64Data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAI9jU8YBgAAAABJRU5ErkJggg==";

      vi.mocked(convertImageToBase64).mockReturnValue(
        `data:image/png;base64,${mockBase64Data}`,
      );

      const result = await readTool.execute(
        { file_path: pngPath },
        testContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("Image file processed");
      expect(result.content).toContain("image/png");
      expect(result.images).toBeDefined();
      expect(result.images).toHaveLength(1);
      expect(result.images![0].data).toBe(mockBase64Data);
      expect(result.images![0].mediaType).toBe("image/png");
      // The original already lives on disk: the source path travels with the
      // image so a shrunk copy (utils/toolImageIngest.ts) can still be traced
      // back to the full-size file.
      expect(result.images![0].path).toBe(pngPath);
      expect(result.shortResult).toContain("Image processed");
    });

    it("should process JPEG image files and return base64 data", async () => {
      const jpegPath = "/test/workdir/test-image.jpeg";
      const mockBase64Data =
        "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wgARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAv/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGKAP/EABUQAQEAAAAAAAAAAAAAAAAAAAAAAf/aAAgBAQABBQJO/8QAFREBAQAAAAAAAAAAAAAAAAAAAAH/2gAIAQMBAT8B";

      vi.mocked(convertImageToBase64).mockReturnValue(
        `data:image/jpeg;base64,${mockBase64Data}`,
      );

      const result = await readTool.execute(
        { file_path: jpegPath },
        testContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("Image file processed");
      expect(result.content).toContain("image/jpeg");
      expect(result.images).toBeDefined();
      expect(result.images).toHaveLength(1);
      expect(result.images![0].data).toBe(mockBase64Data);
      expect(result.images![0].mediaType).toBe("image/jpeg");
    });

    it("should handle image file not found error", async () => {
      const nonExistentPath = "/test/workdir/nonexistent.png";

      vi.mocked(stat).mockRejectedValue(
        new Error("ENOENT: no such file or directory"),
      );
      vi.mocked(convertImageToBase64).mockImplementation(() => {
        throw new Error("ENOENT: no such file or directory");
      });

      const result = await readTool.execute(
        { file_path: nonExistentPath },
        testContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to process image");
    });

    it("should process GIF image files and return base64 data", async () => {
      const gifPath = "/test/workdir/test-image.gif";
      const mockBase64Data =
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

      vi.mocked(convertImageToBase64).mockReturnValue(
        `data:image/gif;base64,${mockBase64Data}`,
      );

      const result = await readTool.execute(
        { file_path: gifPath },
        testContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("Image file processed");
      expect(result.content).toContain("image/gif");
      expect(result.images).toBeDefined();
      expect(result.images).toHaveLength(1);
      expect(result.images![0].data).toBe(mockBase64Data);
      expect(result.images![0].mediaType).toBe("image/gif");
    });

    it("should process WebP image files and return base64 data", async () => {
      const webpPath = "/test/workdir/test-image.webp";
      const mockBase64Data =
        "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

      vi.mocked(convertImageToBase64).mockReturnValue(
        `data:image/webp;base64,${mockBase64Data}`,
      );

      const result = await readTool.execute(
        { file_path: webpPath },
        testContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("Image file processed");
      expect(result.content).toContain("image/webp");
      expect(result.images).toBeDefined();
      expect(result.images).toHaveLength(1);
      expect(result.images![0].data).toBe(mockBase64Data);
      expect(result.images![0].mediaType).toBe("image/webp");
    });

    it("should handle case-insensitive extension detection", async () => {
      const upperCasePath = "/test/workdir/test-image.PNG";
      const mockBase64Data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAI9jU8YBgAAAABJRU5ErkJggg==";

      vi.mocked(convertImageToBase64).mockReturnValue(
        `data:image/png;base64,${mockBase64Data}`,
      );

      const result = await readTool.execute(
        { file_path: upperCasePath },
        testContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("image/png");
      expect(result.images![0].mediaType).toBe("image/png");
    });

    it("should enforce 20MB file size limit", async () => {
      const largePath = "/test/workdir/large-image.png";

      // Mock a file larger than 20MB
      vi.mocked(stat).mockResolvedValue({
        size: 25 * 1024 * 1024,
      } as unknown as Awaited<ReturnType<typeof stat>>);

      const result = await readTool.execute(
        { file_path: largePath },
        testContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Image file exceeds 20MB limit");
      expect(result.error).toContain("25.00MB");
    });

    it("should handle corrupted image files gracefully", async () => {
      const corruptedPath = "/test/workdir/corrupted.png";

      vi.mocked(convertImageToBase64).mockImplementation(() => {
        throw new Error("Invalid image data");
      });

      const result = await readTool.execute(
        { file_path: corruptedPath },
        testContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to process image");
      expect(result.error).toContain("Invalid image data");
    });

    it("should handle unsupported image format gracefully", async () => {
      const unsupportedPath = "/test/workdir/test.bmp";

      // BMP files should not be processed as images (not in supported formats)
      const result = await readTool.execute(
        { file_path: unsupportedPath },
        testContext,
      );

      // Since BMP is not supported, it should fall back to text processing
      expect(result.success).toBe(true);
      // It should not contain image data
      expect(result.images).toBeUndefined();
    });

    it("should handle image processing error with non-Error object", async () => {
      const pngPath = "/test/workdir/test-image.png";
      vi.mocked(convertImageToBase64).mockImplementation(() => {
        throw "String error";
      });

      const result = await readTool.execute(
        { file_path: pngPath },
        testContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to process image: String error");
    });

    it("should handle image file size validation failure", async () => {
      const pngPath = "/test/workdir/test-image.png";
      vi.mocked(stat).mockRejectedValue(new Error("Stat failed"));

      const result = await readTool.execute(
        { file_path: pngPath },
        testContext,
      );

      // validateImageFileSize returns false on error, which triggers processImageFile error catch
      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to process image");
    });
  });

  describe("Binary Documents", () => {
    it("should return error for binary documents", async () => {
      const { isBinaryDocument } = await import("@/utils/fileFormat.js");
      vi.mocked(isBinaryDocument).mockReturnValue(true);

      const result = await readTool.execute(
        { file_path: "/test/doc.pdf" },
        testContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe("Binary document error");
    });
  });

  describe("Permissions", () => {
    it("should deny access if permission is denied", async () => {
      const mockPermissionManager = {
        createContext: vi.fn(),
        checkPermission: vi
          .fn()
          .mockResolvedValue({ behavior: "deny", message: "No access" }),
      };

      const result = await readTool.execute(
        { file_path: "/test/workdir/small.txt" },
        {
          ...testContext,
          permissionManager:
            mockPermissionManager as unknown as ToolContext["permissionManager"],
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe("No access");
    });

    it("should allow access if permission is granted", async () => {
      const mockPermissionManager = {
        createContext: vi.fn(),
        checkPermission: vi.fn().mockResolvedValue({ behavior: "allow" }),
      };

      const result = await readTool.execute(
        { file_path: "/test/workdir/small.txt" },
        {
          ...testContext,
          permissionManager:
            mockPermissionManager as unknown as ToolContext["permissionManager"],
        },
      );

      expect(result.success).toBe(true);
    });
  });

  describe("Edge Cases", () => {
    it("refuses a file over the token budget instead of truncating", async () => {
      const largeContent = "a".repeat(150 * 1024); // 150KB single line
      mockReadFile.mockResolvedValue(largeContent);

      const result = await readTool.execute(
        { file_path: "/test/workdir/very-large.txt" },
        testContext,
      );

      // 150KB / 4 bytesPerToken = ~38400 tokens, over the default 25000 cap:
      // CC throws here instead of handing back a partial page, and the error
      // tells the model how to page.
      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "exceeds maximum allowed tokens (25000). Use offset and limit parameters",
      );
      expect(result.data).toEqual(
        expect.objectContaining({
          type: "error_token_limit_exceeded",
          maxTokens: 25000,
        }),
      );
    });

    it("should be able to read lines beyond the first 100KB", async () => {
      // Create a content that is larger than 100KB
      // Each line is approx 50 chars. 3000 lines * 50 chars = 150,000 chars (~150KB)
      const lines = Array.from(
        { length: 3000 },
        (_, i) => `Line ${i + 1} ${"x".repeat(40)}`,
      );
      const content = lines.join("\n");

      mockReadFile.mockResolvedValue(content);

      const filePath = "/test/workdir/large_json.json";

      // Try to read line 2600
      const result = await readTool.execute(
        {
          file_path: filePath,
          offset: 2600,
          limit: 10,
        },
        testContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain("2600\tLine 2600");
    });

    it("should handle non-Error objects in catch block", async () => {
      mockReadFile.mockRejectedValue("String error");

      const result = await readTool.execute(
        { file_path: "/test/workdir/small.txt" },
        testContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to read file: String error");
    });

    it("returns the content again when the same partial range is read twice", async () => {
      const readFileState = new Map<
        string,
        {
          mtime: number;
          hash: string;
          source: "read";
          offset?: number;
          limit?: number;
        }
      >();
      const filePath = "/test/workdir/medium.txt";

      // First read with explicit offset/limit
      const result1 = await readTool.execute(
        { file_path: filePath, offset: 10, limit: 5 },
        { ...testContext, readFileState },
      );
      expect(result1.success).toBe(true);
      expect(result1.data).toEqual(expect.objectContaining({ type: "text" }));
      expect(readFileState.has(filePath)).toBe(true);

      // Second read of the same range — the model gets the content again, not a
      // "file unchanged, refer to the earlier result" stub.
      const result2 = await readTool.execute(
        { file_path: filePath, offset: 10, limit: 5 },
        { ...testContext, readFileState },
      );
      expect(result2.success).toBe(true);
      expect(result2.data).toEqual(expect.objectContaining({ type: "text" }));
      expect(result2.content).toContain("Line 10");
    });

    it("returns the content again when a full read is repeated", async () => {
      const readFileState = new Map<
        string,
        {
          mtime: number;
          hash: string;
          source: "read";
          offset?: number;
          limit?: number;
        }
      >();
      const filePath = "/test/workdir/small.txt";

      // First full read
      const result1 = await readTool.execute(
        { file_path: filePath },
        { ...testContext, readFileState },
      );
      expect(result1.success).toBe(true);
      expect(result1.data).toEqual(expect.objectContaining({ type: "text" }));

      // Second full read — unchanged file, still the full content
      const result2 = await readTool.execute(
        { file_path: filePath },
        { ...testContext, readFileState },
      );
      expect(result2.success).toBe(true);
      expect(result2.data).toEqual(expect.objectContaining({ type: "text" }));
      expect(result2.content).toContain("Line 5");
    });

    it("should NOT dedup a partial read after a full read (different range)", async () => {
      const readFileState = new Map<
        string,
        {
          mtime: number;
          hash: string;
          source: "read";
          offset?: number;
          limit?: number;
        }
      >();
      const filePath = "/test/workdir/medium.txt";

      // First: full read (offset=undefined)
      const result1 = await readTool.execute(
        { file_path: filePath },
        { ...testContext, readFileState },
      );
      expect(result1.success).toBe(true);

      // Second: partial read — should return content, not "unchanged"
      const result2 = await readTool.execute(
        { file_path: filePath, offset: 10, limit: 5 },
        { ...testContext, readFileState },
      );
      expect(result2.success).toBe(true);
      expect(result2.data).toEqual(expect.objectContaining({ type: "text" }));
      expect(result2.content).toContain("Line 10");
    });

    it("refuses a read past the byte cap and points at offset/limit", async () => {
      const filePath = "/test/workdir/small.txt";
      const fileReadingLimits = { maxSizeBytes: 10, maxTokens: 100 };

      const result = await readTool.execute(
        { file_path: filePath },
        { ...testContext, fileReadingLimits },
      );

      // CC throws on the total file size rather than handing back a head slice
      // the model would mistake for the whole file.
      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "File content (34 bytes) exceeds maximum allowed size (10 bytes). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.",
      );
    });

    it("serves an explicit range from the whole file, not the head", async () => {
      const filePath = "/test/workdir/medium.txt";
      const fileReadingLimits = { maxSizeBytes: 10, maxTokens: 100 };

      const result = await readTool.execute(
        { file_path: filePath, offset: 10, limit: 5 },
        { ...testContext, fileReadingLimits },
      );

      // An explicit range is served from the whole file, so the byte cap does
      // not turn it into a head-only page.
      expect(result.success).toBe(true);
      expect(result.content).toContain("Line 10");
      expect(result.content).not.toContain("exceeds maximum allowed");
    });
  });

  describe("Auto-memory staleness note", () => {
    const memoryDir = "/test/workdir/memory";
    const memoryFile = `${memoryDir}/user_role.md`;

    function mockMtime(mtimeMs: number) {
      mockStat.mockResolvedValue({
        size: 32,
        mtime: { getTime: () => mtimeMs },
      } as unknown as Awaited<ReturnType<typeof stat>>);
    }

    beforeEach(() => {
      mockFiles[memoryFile] = "# User role\n\nSenior engineer";
    });

    it("prepends a staleness note for a memory older than a day", async () => {
      mockMtime(Date.now() - 47 * 86_400_000);

      const result = await readTool.execute(
        { file_path: memoryFile },
        { ...testContext, autoMemoryDir: memoryDir },
      );

      expect(result.success).toBe(true);
      expect(result.content).toMatch(
        /^<system-reminder>This memory is 47 days old\. /,
      );
      expect(result.content).toContain(
        "Verify against current code before asserting as fact.</system-reminder>",
      );
      // The note sits in front of the numbered body, which carries no header.
      expect(result.content).toContain("\n1\t# User role");
    });

    it("leaves a memory from today or yesterday unannotated", async () => {
      mockMtime(Date.now() - 3_600_000);

      const today = await readTool.execute(
        { file_path: memoryFile },
        { ...testContext, autoMemoryDir: memoryDir },
      );
      mockMtime(Date.now() - 30 * 3_600_000);
      const yesterday = await readTool.execute(
        { file_path: memoryFile },
        { ...testContext, autoMemoryDir: memoryDir },
      );

      expect(today.content).not.toContain("<system-reminder>");
      expect(yesterday.content).not.toContain("<system-reminder>");
      expect(yesterday.content.startsWith("1\t# User role")).toBe(true);
    });

    it("leaves files outside the memory directory unannotated", async () => {
      mockMtime(Date.now() - 47 * 86_400_000);

      const result = await readTool.execute(
        { file_path: "/test/workdir/small.txt" },
        { ...testContext, autoMemoryDir: memoryDir },
      );

      expect(result.content).not.toContain("<system-reminder>");
    });

    it("annotates nothing when auto-memory is off (no memory directory)", async () => {
      mockMtime(Date.now() - 47 * 86_400_000);

      const result = await readTool.execute(
        { file_path: memoryFile },
        testContext,
      );

      expect(result.content).not.toContain("<system-reminder>");
    });
  });

  describe("Nested memory trigger", () => {
    function buildMessageManager(
      triggerNestedMemory: ReturnType<typeof vi.fn>,
    ) {
      return {
        triggerFileRead: vi.fn(),
        triggerNestedMemory,
        triggerSkillDiscovery: vi.fn(),
        recordFileRead: vi.fn(),
      } as unknown as MessageManager;
    }

    it("asks for the directories above the file it just read", async () => {
      const triggerNestedMemory = vi.fn();

      await readTool.execute(
        { file_path: "/test/workdir/subdir/nested.txt" },
        {
          ...testContext,
          messageManager: buildMessageManager(triggerNestedMemory),
        },
      );

      expect(triggerNestedMemory).toHaveBeenCalledWith(
        "/test/workdir/subdir/nested.txt",
      );
    });

    it("hands the content it read to the manager's read ledger", async () => {
      // Pooled core tools: this is the only place the read is recorded — the
      // transcript scan sees a REPL block, not a Read block (recordFileRead).
      const recordFileRead = vi.fn();

      await readTool.execute(
        { file_path: "subdir/nested.txt" },
        {
          ...testContext,
          messageManager: {
            triggerFileRead: vi.fn(),
            triggerNestedMemory: vi.fn(),
            triggerSkillDiscovery: vi.fn(),
            recordFileRead,
          } as unknown as MessageManager,
        },
      );

      expect(recordFileRead).toHaveBeenCalledWith(
        "/test/workdir/subdir/nested.txt",
        "Nested file content",
      );
    });
    it("resolves a relative path before triggering", async () => {
      const triggerNestedMemory = vi.fn();

      await readTool.execute(
        { file_path: "subdir/nested.txt" },
        {
          ...testContext,
          messageManager: buildMessageManager(triggerNestedMemory),
        },
      );

      expect(triggerNestedMemory).toHaveBeenCalledWith(
        "/test/workdir/subdir/nested.txt",
      );
    });

    it("reports the rule trigger as an absolute path", async () => {
      const triggerFileRead = vi.fn();
      const triggerNestedMemory = vi.fn();

      await readTool.execute(
        { file_path: "subdir/nested.txt" },
        {
          ...testContext,
          messageManager: {
            triggerFileRead,
            triggerNestedMemory,
            triggerSkillDiscovery: vi.fn(),
          } as unknown as MessageManager,
        },
      );

      // Rule matching resolves the path against the rule's own base (and may
      // need to map a worktree), so it must never receive a session-relative
      // path that already baked in the wrong base.
      expect(triggerFileRead).toHaveBeenCalledWith(
        "/test/workdir/subdir/nested.txt",
      );
    });

    it("does not trigger when the read itself fails", async () => {
      const triggerNestedMemory = vi.fn();

      const result = await readTool.execute(
        { file_path: "/test/workdir/missing.txt" },
        {
          ...testContext,
          messageManager: buildMessageManager(triggerNestedMemory),
        },
      );

      expect(result.success).toBe(false);
      expect(triggerNestedMemory).not.toHaveBeenCalled();
    });

    it("returns content and re-probes on a repeated read", async () => {
      const triggerNestedMemory = vi.fn();
      const readFileState = new Map<
        string,
        {
          mtime: number;
          hash: string;
          source: "read";
          offset?: number;
          limit?: number;
        }
      >();
      const filePath = "/test/workdir/small.txt";

      await readTool.execute(
        { file_path: filePath },
        {
          ...testContext,
          readFileState,
          messageManager: buildMessageManager(triggerNestedMemory),
        },
      );
      triggerNestedMemory.mockClear();

      const second = await readTool.execute(
        { file_path: filePath },
        {
          ...testContext,
          readFileState,
          messageManager: buildMessageManager(triggerNestedMemory),
        },
      );

      // A repeat read is a real read now: content comes back, and the probe
      // runs again (the manager's own pending set dedups the injection).
      expect(second.data).toEqual(expect.objectContaining({ type: "text" }));
      expect(second.content).toContain("Line 1");
      expect(triggerNestedMemory).toHaveBeenCalledWith(filePath);
    });
  });

  describe("Subtree skill trigger", () => {
    function buildMessageManager(
      triggerSkillDiscovery: ReturnType<typeof vi.fn>,
    ) {
      return {
        triggerFileRead: vi.fn(),
        triggerNestedMemory: vi.fn(),
        triggerSkillDiscovery,
        recordFileRead: vi.fn(),
      } as unknown as MessageManager;
    }

    it("records the file it just read, so the directories above it get probed", async () => {
      const triggerSkillDiscovery = vi.fn();

      const result = await readTool.execute(
        { file_path: "subdir/nested.txt" },
        {
          ...testContext,
          messageManager: buildMessageManager(triggerSkillDiscovery),
        },
      );

      // A failing read must not look like a successful one just because the
      // trigger is fire-and-forget.
      expect(result.success).toBe(true);
      // Resolved, like the read itself: the walk needs absolute ancestors.
      expect(triggerSkillDiscovery).toHaveBeenCalledWith(
        "/test/workdir/subdir/nested.txt",
      );
    });

    it("does not record a read that failed", async () => {
      const triggerSkillDiscovery = vi.fn();

      await readTool.execute(
        { file_path: "/test/workdir/missing.txt" },
        {
          ...testContext,
          messageManager: buildMessageManager(triggerSkillDiscovery),
        },
      );

      expect(triggerSkillDiscovery).not.toHaveBeenCalled();
    });

    it("records a repeated read too", async () => {
      const triggerSkillDiscovery = vi.fn();
      const readFileState = new Map<
        string,
        {
          mtime: number;
          hash: string;
          source: "read";
          offset?: number;
          limit?: number;
        }
      >();
      const filePath = "/test/workdir/small.txt";

      await readTool.execute(
        { file_path: filePath },
        {
          ...testContext,
          readFileState,
          messageManager: buildMessageManager(triggerSkillDiscovery),
        },
      );
      triggerSkillDiscovery.mockClear();

      await readTool.execute(
        { file_path: filePath },
        {
          ...testContext,
          readFileState,
          messageManager: buildMessageManager(triggerSkillDiscovery),
        },
      );

      // A repeat read returns content like any other read, so it is recorded
      // like any other read; the manager dedups the walk itself.
      expect(triggerSkillDiscovery).toHaveBeenCalledWith(filePath);
    });
  });
});
