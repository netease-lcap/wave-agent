/**
 * The CLI's exit criterion, against real git.
 *
 * "Should the worktree be removed on exit?" used to be answered by comparing the
 * branch with the repository's default branch (`origin/main..HEAD`), which says
 * yes for a worktree cut from a feature branch the moment it opens and stays yes
 * forever once its commits have been squash-merged upstream — so a clean worktree
 * this session never touched was reported as having commits to lose. The
 * criterion is now "how far has HEAD moved since this session took the worktree
 * over?" plus "is anything uncommitted?", which is what Claude Code's
 * `WorktreeExitDialog` asks.
 *
 * Mocked git cannot tell those two questions apart (a handler answers whatever
 * the test wired up), so the difference is pinned here against real repositories.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  assessWorktreeSessionChanges,
  type WorktreeSession,
} from "../../src/utils/worktree.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Modify a tracked file and commit it — `-a` keeps `.wave/` out of the commit. */
function commit(cwd: string, message: string): void {
  fs.appendFileSync(path.join(cwd, "file.txt"), `${message}\n`);
  git(cwd, ["commit", "-a", "-m", message, "-q"]);
}

/**
 * What the old criterion answered: commits this branch has that the default
 * branch does not. Every regression case below asserts this is > 0 while the new
 * criterion says there is nothing to lose — that difference IS the fix.
 */
function commitsAgainstDefaultBranch(cwd: string): number {
  return Number.parseInt(
    git(cwd, ["rev-list", "--count", "origin/main..HEAD"]),
    10,
  );
}

describe("worktree exit criterion with real git", () => {
  let repoRoot: string;
  let originRoot: string;

  /** A worktree plus the session record `createWorktree` would have produced. */
  function addWorktree(name: string, base: string): WorktreeSession {
    const worktreePath = path.join(repoRoot, ".wave", "worktrees", name);
    const branch = `worktree-${name}`;
    git(repoRoot, ["worktree", "add", "-b", branch, worktreePath, base]);
    return {
      name,
      path: worktreePath,
      branch,
      repoRoot,
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: true,
      // What `createWorktree` records right after creation.
      baseCommit: git(worktreePath, ["rev-parse", "HEAD"]),
    };
  }

  beforeAll(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wave-exit-criterion-"));
    originRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wave-exit-origin-"));
    git(originRoot, ["init", "--bare", "-b", "main", "-q"]);
    git(repoRoot, ["init", "-b", "main", "-q"]);
    git(repoRoot, ["config", "user.name", "Wave Test"]);
    git(repoRoot, ["config", "user.email", "wave-test@example.com"]);
    git(repoRoot, ["remote", "add", "origin", originRoot]);
    fs.writeFileSync(path.join(repoRoot, "file.txt"), "v1\n");
    git(repoRoot, ["add", "file.txt"]);
    git(repoRoot, ["commit", "-m", "init", "-q"]);
    git(repoRoot, ["push", "-u", "origin", "main", "-q"]);
  });

  afterAll(() => {
    // Every worktree lives inside the repository (.wave/worktrees/<name>), so
    // removing the repository removes them too — nothing has to be unregistered
    // first once the directory is gone.
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(originRoot, { recursive: true, force: true });
  });

  it("reports a clean, untouched worktree as removable", async () => {
    const session = addWorktree("untouched", "HEAD");

    expect(session.baseCommit).toBe(git(session.path, ["rev-parse", "HEAD"]));
    expect(await assessWorktreeSessionChanges(session)).toEqual({
      hasUncommittedChanges: false,
      hasNewCommits: false,
    });
  });

  it("counts an uncommitted file", async () => {
    const session = addWorktree("dirty", "HEAD");
    fs.writeFileSync(path.join(session.path, "scratch.txt"), "wip\n");

    expect(await assessWorktreeSessionChanges(session)).toEqual({
      hasUncommittedChanges: true,
      hasNewCommits: false,
    });
  });

  it("counts a commit this session made", async () => {
    const session = addWorktree("committed", "HEAD");
    commit(session.path, "session work");

    expect(await assessWorktreeSessionChanges(session)).toEqual({
      hasUncommittedChanges: false,
      hasNewCommits: true,
    });
    // Two commits once the baseline is ignored — the exit only asks "any?".
    expect(
      git(session.path, ["rev-list", "--count", `${session.baseCommit}..HEAD`]),
    ).toBe("1");
  });

  it("does not take commits the branch already had for this session's work", async () => {
    // The worktree is cut from a feature branch that is ahead of origin/main:
    // the shape where opening the worktree was enough to be told "you have new
    // commits" and pressing enter kept an empty worktree.
    git(repoRoot, ["checkout", "-b", "feature", "-q"]);
    commit(repoRoot, "feature work");
    const session = addWorktree("from-feature", "HEAD");

    expect(commitsAgainstDefaultBranch(session.path)).toBe(1);
    expect(await assessWorktreeSessionChanges(session)).toEqual({
      hasUncommittedChanges: false,
      hasNewCommits: false,
    });

    git(repoRoot, ["checkout", "main", "-q"]);
  });

  it("does not take an earlier session's squash-merged commit for this session's", async () => {
    const first = addWorktree("squashed", "HEAD");
    commit(first.path, "work that got merged upstream");

    // Squash-merge upstream: origin/main carries the same change under a new sha,
    // so the worktree's commit is not an ancestor of it and `origin/main..HEAD`
    // stays non-empty forever.
    git(repoRoot, ["merge", "--squash", first.branch]);
    git(repoRoot, ["commit", "-m", "squash-merge", "-q"]);
    git(repoRoot, ["push", "origin", "main", "-q"]);

    // A later session picks the same worktree up again and does nothing.
    const reused: WorktreeSession = {
      ...first,
      baseCommit: git(first.path, ["rev-parse", "HEAD"]),
    };

    expect(commitsAgainstDefaultBranch(reused.path)).toBe(1);
    expect(await assessWorktreeSessionChanges(reused)).toEqual({
      hasUncommittedChanges: false,
      hasNewCommits: false,
    });
  });

  it("does not judge commits when there is no baseline", async () => {
    const session = addWorktree("no-baseline", "HEAD");
    commit(session.path, "work nobody can attribute");

    // Hook-based worktrees (and any creation whose HEAD could not be read) carry
    // no baseCommit; the exit then decides on uncommitted files alone instead of
    // treating "no baseline" as "has commits".
    expect(
      await assessWorktreeSessionChanges({ ...session, baseCommit: undefined }),
    ).toEqual({ hasUncommittedChanges: false, hasNewCommits: false });
  });
});
