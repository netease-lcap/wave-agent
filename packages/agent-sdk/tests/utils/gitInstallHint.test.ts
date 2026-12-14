import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync } from "node:fs";

// Only `existsSync` is read (the "cwd still there?" guard) — everything else in
// the module is pure.
vi.mock("node:fs", () => ({ existsSync: vi.fn() }));

import {
  GIT_MISSING_CODE,
  createGitMissingError,
  gitInstallHint,
  gitMissingMessage,
  isGitMissingError,
  normalizeGitSpawnFailure,
} from "../../src/utils/gitInstallHint.js";

/** node's spawn failure: the binary never started, so there is no stderr. */
function spawnFailure(code = "ENOENT") {
  return Object.assign(new Error(`spawn git ${code}`), {
    code,
    syscall: `spawn git ${code}`,
    stderr: "",
  });
}

describe("gitInstallHint", () => {
  it("names the install step for the platform and says to restart", () => {
    expect(gitInstallHint("win32")).toContain("git-scm.com/download/win");
    expect(gitInstallHint("darwin")).toContain("xcode-select --install");
    expect(gitInstallHint("linux")).toContain("package manager");
    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(gitInstallHint(platform)).toContain("then restart the app.");
    }
  });

  it("only spells out an install command where Claude Code does", () => {
    // macOS 那句是 CC 的原话；Windows 只给下载页、Linux 只说包管理器 ——
    // 自创的 `winget` / `apt install git` 会把用户送到我们猜的命令上。
    expect(gitInstallHint("darwin")).toContain("`xcode-select --install`");
    expect(gitInstallHint("win32")).not.toMatch(/winget|choco|scoop/);
    expect(gitInstallHint("linux")).not.toMatch(/apt|dnf|pacman/);
  });

  it("leads the message with what is missing", () => {
    expect(gitMissingMessage("linux")).toBe(
      `Git is required but was not found. ${gitInstallHint("linux")}`,
    );
  });
});

describe("normalizeGitSpawnFailure", () => {
  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(true);
  });

  it("rewrites a git that never started into the install sentence", () => {
    const error = spawnFailure();
    const normalized = normalizeGitSpawnFailure(
      "git",
      { cwd: "/repo" },
      error,
    ) as {
      message: string;
      code: unknown;
      gitMissing?: boolean;
      syscall?: string;
    };

    // Same object, mutated: `syscall` / `spawnargs` survive for diagnostics.
    expect(normalized).toBe(error);
    expect(normalized.message).toBe(gitMissingMessage());
    expect(normalized.code).toBe(GIT_MISSING_CODE);
    expect(normalized.syscall).toBe("spawn git ENOENT");
    expect(isGitMissingError(normalized)).toBe(true);
  });

  it("leaves EACCES alone: git is there, it just could not be started", () => {
    // 「找不到」与「找到了但起不来」是两件事：后者按「没装 git」提示会让人把
    // 已经装好的 git 再装一遍，问题照旧。EACCES 保留 git/node 自己的措辞。
    const normalized = normalizeGitSpawnFailure(
      "git",
      { cwd: "/repo" },
      spawnFailure("EACCES"),
    );
    expect(isGitMissingError(normalized)).toBe(false);
  });

  it("leaves a git that started and failed alone (stderr classifies it)", () => {
    // `GitService.handleGitError` reads `stderr` to tell "repository not found"
    // from "auth failed" from "rate limited"; rewriting this would flatten all
    // of them into "git is missing".
    const error = Object.assign(new Error("git failed"), {
      code: 128,
      stderr: "fatal: not a git repository",
    });

    expect(normalizeGitSpawnFailure("git", { cwd: "/repo" }, error)).toBe(
      error,
    );
    expect(error.message).toBe("git failed");
    expect(isGitMissingError(error)).toBe(false);
  });

  it("leaves ENOENT alone when stderr is non-empty", () => {
    const error = spawnFailure();
    (error as { stderr: string }).stderr = "fatal: something";

    expect(normalizeGitSpawnFailure("git", { cwd: "/repo" }, error)).toBe(
      error,
    );
    expect(isGitMissingError(error)).toBe(false);
  });

  it("leaves ENOENT alone when the cwd is gone", () => {
    // Node answers ENOENT for a missing *cwd* as well. Calling that "git is not
    // installed" would be a lie, and it is the path a session opened in a
    // deleted worktree takes (spec multi-agent/worktree.md「手动删除 worktree 后
    // 会话自动恢复」).
    vi.mocked(existsSync).mockReturnValue(false);
    const error = spawnFailure();

    expect(normalizeGitSpawnFailure("git", { cwd: "/gone" }, error)).toBe(
      error,
    );
    expect(isGitMissingError(error)).toBe(false);
  });

  it("leaves other commands alone even when the cwd is fine", () => {
    const error = spawnFailure();
    expect(normalizeGitSpawnFailure("rg", { cwd: "/repo" }, error)).toBe(error);
    expect(isGitMissingError(error)).toBe(false);
  });

  it("returns non-object failures untouched", () => {
    expect(normalizeGitSpawnFailure("git", { cwd: "/repo" }, null)).toBeNull();
    expect(normalizeGitSpawnFailure("git", { cwd: "/repo" }, "boom")).toBe(
      "boom",
    );
  });
});

describe("createGitMissingError", () => {
  it("carries the shared sentence and the marker hosts branch on", () => {
    const error = createGitMissingError("linux");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(gitMissingMessage("linux"));
    expect(error.code).toBe(GIT_MISSING_CODE);
    expect(isGitMissingError(error)).toBe(true);
  });

  it("does not mistake an ordinary error for it", () => {
    expect(isGitMissingError(new Error("nope"))).toBe(false);
    expect(isGitMissingError(undefined)).toBe(false);
  });
});
