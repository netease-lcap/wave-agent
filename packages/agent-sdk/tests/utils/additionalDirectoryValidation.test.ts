import { describe, it, expect, vi, beforeEach } from "vitest";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateAdditionalDirectory } from "../../src/utils/additionalDirectoryValidation.js";

vi.mock("node:fs/promises");

const WORKDIR = path.resolve("/fake/worktree");
const EXTRA = path.resolve("/fake/extra");

function mockStatAsDirectory(): void {
  vi.mocked(stat).mockResolvedValue({
    isDirectory: () => true,
  } as unknown as Awaited<ReturnType<typeof stat>>);
}

function mockStatError(code: string): void {
  vi.mocked(stat).mockRejectedValue(
    Object.assign(new Error(code), { code }) as NodeJS.ErrnoException,
  );
}

describe("validateAdditionalDirectory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStatAsDirectory();
  });

  it("reports an empty argument without touching the filesystem", async () => {
    const result = await validateAdditionalDirectory("   ", {
      workdir: WORKDIR,
    });

    expect(result).toEqual({ resultType: "emptyPath" });
    expect(stat).not.toHaveBeenCalled();
  });

  it("reports a missing path instead of throwing", async () => {
    mockStatError("ENOENT");

    const result = await validateAdditionalDirectory("/fake/missing", {
      workdir: WORKDIR,
    });

    expect(result).toEqual({
      resultType: "pathNotFound",
      directoryPath: "/fake/missing",
      absolutePath: path.resolve("/fake/missing"),
    });
  });

  it("treats an inaccessible path as missing", async () => {
    mockStatError("EACCES");

    const result = await validateAdditionalDirectory("/fake/locked", {
      workdir: WORKDIR,
    });

    expect(result.resultType).toBe("pathNotFound");
  });

  it("rethrows an unexpected stat failure", async () => {
    mockStatError("EIO");

    await expect(
      validateAdditionalDirectory("/fake/broken", { workdir: WORKDIR }),
    ).rejects.toThrow("EIO");
  });

  it("reports a file as not a directory", async () => {
    vi.mocked(stat).mockResolvedValue({
      isDirectory: () => false,
    } as unknown as Awaited<ReturnType<typeof stat>>);

    const result = await validateAdditionalDirectory("/fake/file.txt", {
      workdir: WORKDIR,
    });

    expect(result).toEqual({
      resultType: "notADirectory",
      directoryPath: "/fake/file.txt",
      absolutePath: path.resolve("/fake/file.txt"),
    });
  });

  it("rejects a directory the working directory already covers", async () => {
    const nested = path.join(WORKDIR, "packages", "core");

    const result = await validateAdditionalDirectory(nested, {
      workdir: WORKDIR,
    });

    expect(result).toEqual({
      resultType: "alreadyInWorkingDirectory",
      directoryPath: nested,
      workingDir: WORKDIR,
    });
  });

  it("rejects a directory an existing additional directory covers", async () => {
    const nested = path.join(EXTRA, "exports");

    const result = await validateAdditionalDirectory(nested, {
      workdir: WORKDIR,
      workingDirectories: [EXTRA],
    });

    expect(result).toEqual({
      resultType: "alreadyInWorkingDirectory",
      directoryPath: nested,
      workingDir: EXTRA,
    });
  });

  it("accepts a directory outside the session working directories", async () => {
    const outside = path.resolve("/fake/outside");

    const result = await validateAdditionalDirectory(outside, {
      workdir: WORKDIR,
    });

    expect(result).toEqual({ resultType: "success", absolutePath: outside });
  });

  it("resolves a relative path against the working directory", async () => {
    const result = await validateAdditionalDirectory("../shared", {
      workdir: WORKDIR,
    });

    expect(result).toEqual({
      resultType: "success",
      absolutePath: path.resolve(WORKDIR, "../shared"),
    });
  });

  it("expands a ~ prefix against the home directory", async () => {
    const result = await validateAdditionalDirectory("~/exports", {
      workdir: WORKDIR,
    });

    expect(result).toEqual({
      resultType: "success",
      absolutePath: path.resolve(os.homedir(), "exports"),
    });
  });
});
