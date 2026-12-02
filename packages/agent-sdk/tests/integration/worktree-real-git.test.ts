/**
 * Real-git integration tests for worktreeUtils.
 *
 * Unlike tests/utils/worktreeUtils.test.ts (which mocks child_process and
 * fs), these tests run against a real git repository in a temp directory:
 * worktree creation, branch handling, file independence, change counting and
 * removal are all verified through actual `git worktree` operations.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";

import {
  createWorktree,
  removeWorktree,
  countWorktreeChanges,
} from "../../src/utils/worktreeUtils.js";
import {
  dropWorktreeRegistration,
  probeWorktreePointer,
} from "../../src/utils/worktreeRemoval.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();
}

describe("worktreeUtils with real git", () => {
  let repoRoot: string;

  beforeAll(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wave-git-real-"));
    git(repoRoot, ["init", "-b", "main", "-q"]);
    git(repoRoot, ["config", "user.name", "Wave Test"]);
    git(repoRoot, ["config", "user.email", "wave-test@example.com"]);
    fs.writeFileSync(path.join(repoRoot, "file.txt"), "v1\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "init", "-q"]);
  });

  afterAll(() => {
    // Remove any leftover worktrees first: git refuses to delete a repo
    // that still has registered worktrees.
    try {
      git(repoRoot, ["worktree", "prune"]);
    } catch {
      // ignore — repo may already be gone
    }
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it("creates a worktree from HEAD with its own branch", async () => {
    const info = createWorktree("real-git-test", repoRoot, {
      baseRef: "head",
    });
    try {
      expect(info.isNew).toBe(true);
      // git reports POSIX long paths (C:/Users/runneradmin/...) while
      // os.tmpdir()/mkdtemp can yield 8.3 short names (C:\Users\RUNNER~1\...)
      // on Windows — compare only the parts that don't depend on the user
      // directory form: the temp dir basename and the worktree path shape.
      expect(path.basename(info.repoRoot)).toBe(path.basename(repoRoot));
      expect(info.path).toContain(path.join(".wave", "worktrees"));
      expect(path.basename(info.path)).toBe("real-git-test");
      expect(fs.existsSync(info.path)).toBe(true);

      // The dedicated worktree branch exists in the real repo.
      const branches = git(repoRoot, ["branch", "--list", info.branch]);
      expect(branches).toContain(info.branch);
    } finally {
      await removeWorktree(info);
    }
  });

  it("keeps files created in the worktree out of the main repo", async () => {
    const info = createWorktree("real-git-isolated", repoRoot, {
      baseRef: "head",
    });
    try {
      fs.writeFileSync(path.join(info.path, "worktree-only.txt"), "hello\n");
      // Untracked file inside the worktree must not leak into the main repo.
      const status = git(repoRoot, ["status", "--porcelain"]);
      expect(status).not.toContain("worktree-only.txt");
    } finally {
      await removeWorktree(info);
    }
  });

  it("removes the worktree directory and its branch", async () => {
    const info = createWorktree("real-git-remove", repoRoot, {
      baseRef: "head",
    });
    const worktreePath = info.path;
    const branchName = info.branch;
    await removeWorktree(info);

    expect(fs.existsSync(worktreePath)).toBe(false);
    const branches = git(repoRoot, ["branch", "--list", branchName]);
    expect(branches).not.toContain(branchName);
  });

  it("creates a worktree from the default remote branch (baseRef fresh)", async () => {
    // origin/main is needed for the default "fresh" path — point origin at
    // this same repo and fetch so refs/remotes/origin/main exists.
    git(repoRoot, ["remote", "add", "origin", repoRoot]);
    git(repoRoot, ["fetch", "origin", "-q"]);

    const info = createWorktree("real-git-fresh", repoRoot);
    try {
      expect(info.isNew).toBe(true);
      // Content of the default branch is present in the new worktree.
      expect(fs.existsSync(path.join(info.path, "file.txt"))).toBe(true);
    } finally {
      await removeWorktree(info);
      git(repoRoot, ["remote", "remove", "origin"]);
    }
  });

  it("drops the registration so git stops listing a half-deleted worktree and frees its branch", async () => {
    // The state issue #3280 is about: the content pass deleted part of the tree
    // and then hit a held file, so the directory is not a checkout any more.
    // Keeping the registration adds one permanent entry to `git worktree list`
    // per failed delete — no session is left to retrigger a cleanup — and keeps
    // `branch -D` refusing the branch the removal deliberately kept.
    const info = createWorktree("real-git-drop", repoRoot, { baseRef: "head" });
    // Both sides of the comparison have to be in git's own path form: mkdtemp
    // yields 8.3 short names on some Windows machines, git prints long ones.
    const worktreePath = fs.realpathSync(info.path);
    const longRepoRoot = git(repoRoot, ["rev-parse", "--show-toplevel"]);
    // Stand in for the half-deleted tree: one entry gone, real work still in it.
    fs.rmSync(path.join(worktreePath, "file.txt"), { force: true });
    const leftover = path.join(worktreePath, "local-work.txt");
    fs.writeFileSync(leftover, "uncommitted\n");

    try {
      // Before the drop git both lists it and refuses its branch.
      expect(git(longRepoRoot, ["worktree", "list"])).toContain(
        path.basename(worktreePath),
      );
      expect(() => git(longRepoRoot, ["branch", "-D", info.branch])).toThrow();

      const probe = probeWorktreePointer(worktreePath);
      expect(probe.kind).toBe("pointer");
      const outcome = await dropWorktreeRegistration({
        worktreePath,
        repoRoot: longRepoRoot,
        pointer: probe.kind === "pointer" ? probe.pointer : null,
      });

      expect(outcome.dropped).toBe(true);
      // Measured against real git: the entry leaves the listing the moment its
      // `gitdir` file goes, and the branch is no longer checked out anywhere.
      expect(git(longRepoRoot, ["worktree", "list"])).not.toContain(
        path.basename(worktreePath),
      );
      expect(() =>
        git(longRepoRoot, ["branch", "-D", info.branch]),
      ).not.toThrow();
      // What the user still has on disk is untouched: dropping the registration
      // deregisters the directory, it does not empty it.
      expect(fs.readFileSync(leftover, "utf8")).toBe("uncommitted\n");
    } finally {
      git(repoRoot, ["worktree", "prune"]);
      fs.rmSync(info.path, { recursive: true, force: true });
    }
  });

  it("counts commits made inside the worktree since creation", async () => {
    const info = createWorktree("real-git-count", repoRoot, {
      baseRef: "head",
    });
    try {
      fs.writeFileSync(path.join(info.path, "changed.txt"), "x\n");
      git(info.path, ["add", "changed.txt"]);
      git(info.path, ["commit", "-m", "worktree change", "-q"]);

      const changes = countWorktreeChanges(info.path, info.originalHeadCommit);
      expect(changes).toEqual({ changedFiles: 0, commits: 1 });
    } finally {
      await removeWorktree(info);
    }
  });
});
