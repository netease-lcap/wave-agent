import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "node:path";
import * as worktreeUtils from "@/utils/worktreeUtils.js";
import * as worktreeRemoval from "@/utils/worktreeRemoval.js";
import * as gitUtils from "@/utils/gitUtils.js";
import { clearGlobalLogger, setGlobalLogger } from "@/utils/globalLogger.js";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";

interface GitResult {
  stdout: string;
  stderr: string;
}

const { git } = vi.hoisted(() => {
  const git = {
    calls: [] as Array<{ cmd: string; args: string[]; opts: unknown }>,
    handler: (): GitResult => ({ stdout: "", stderr: "" }) as GitResult,
  } as {
    calls: Array<{ cmd: string; args: string[]; opts: unknown }>;
    handler: (cmd: string, args: string[], opts: unknown) => GitResult;
  };
  return { git };
});

vi.mock("node:child_process", async () => {
  // execFileAsyncHidden drives this through node native callback shape —
  // (error, stdout, stderr). Answering with one merged object instead hides
  // exactly the shape mismatch that once shipped a bare-stdout regression.
  const execFile = vi.fn(
    (
      cmd: string,
      args: string[],
      opts: unknown,
      cb?: (err: unknown, stdout?: string, stderr?: string) => void,
    ) => {
      git.calls.push({ cmd, args, opts });
      try {
        const res: GitResult = git.handler(cmd, args, opts);
        cb?.(null, res.stdout, res.stderr);
      } catch (error) {
        cb?.(error);
      }
      return {};
    },
  );
  return { execFile, execFileSync: vi.fn() };
});

/**
 * Fake filesystem for the removal tests.
 *
 * The removal touches the tree in a specific ORDER — read the `.git` pointer,
 * delete the tree's contents (keeping that pointer on disk), unlink the
 * pointer, remove the now-empty shell, and drop git's registration when one of
 * those failed — so the fake records every mutating call in `ops`. Order is the
 * whole point of the implementation, and only an ordered log can assert it.
 */
const fakeFs = vi.hoisted(() => {
  interface FakeEntry {
    name: string;
    link: boolean;
    dir: boolean;
  }
  const state = {
    /** Regular files: path → text content */
    files: new Map<string, string>(),
    /** Directories that exist without being anybody's readdir result */
    dirs: new Set<string>(),
    /** Directory → entries `readdirSync` reports for it */
    children: new Map<string, FakeEntry[]>(),
    /** Reparse points: `unlinkSync` fails on them, `rmdirSync` removes them */
    links: new Set<string>(),
    rmError: null as unknown,
    unlinkError: null as unknown,
    /** Mutating calls in order: "unlink:<path>", "rm:<path>", "write:<path>"… */
    ops: [] as string[],
    /** Anything written through `fs.promises.writeFile` — only ever asserted empty */
    written: [] as Array<{ file: string; content: unknown }>,
    /** rmSync is called with the Windows extended-length prefix; strip it */
    key(p: unknown) {
      return String(p).replace(/^\\\\\?\\/, "");
    },
    reset() {
      state.files.clear();
      state.dirs.clear();
      state.children.clear();
      state.links.clear();
      state.rmError = null;
      state.unlinkError = null;
      state.ops = [];
      state.written = [];
    },
  };
  return state;
});

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  lstatSync: vi.fn(),
  realpathSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  appendFileSync: vi.fn(),
  rmSync: vi.fn(),
  unlinkSync: vi.fn(),
  rmdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  promises: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    copyFile: vi.fn(),
    cp: vi.fn(),
    readdir: vi.fn(),
    rm: vi.fn(),
    unlink: vi.fn(),
    rmdir: vi.fn(),
  },
}));

vi.mock("@/utils/gitUtils.js");

function gitCallsWith(fragments: string[]) {
  return git.calls.filter((c) => fragments.every((f) => c.args.includes(f)));
}

function enoent() {
  return Object.assign(new Error("ENOENT: no such file or directory"), {
    code: "ENOENT",
  });
}

/** readFile mock that returns content for exact paths and ENOENT otherwise */
function mockReadFile(map: Record<string, string>) {
  vi.mocked(fs.promises.readFile).mockImplementation(async (p) => {
    for (const [filePath, content] of Object.entries(map)) {
      if (p === filePath) return content;
    }
    throw enoent();
  });
}

describe("worktreeUtils", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    git.calls.length = 0;
    git.handler = () => ({ stdout: "", stderr: "" });
    // Default: neither settings.local.json nor .worktreeinclude exist
    vi.mocked(fs.promises.readFile).mockRejectedValue(enoent());
    vi.mocked(fs.promises.writeFile).mockResolvedValue(undefined);
    vi.mocked(fs.promises.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.promises.copyFile).mockResolvedValue(undefined);
    vi.mocked(fs.promises.cp).mockResolvedValue(undefined);
  });

  describe("validateWorktreeName", () => {
    it("accepts valid names", () => {
      expect(() =>
        worktreeUtils.validateWorktreeName("my-feature"),
      ).not.toThrow();
      expect(() => worktreeUtils.validateWorktreeName("a")).not.toThrow();
      expect(() => worktreeUtils.validateWorktreeName("foo/bar")).not.toThrow();
      expect(() =>
        worktreeUtils.validateWorktreeName("feat_1.0"),
      ).not.toThrow();
    });

    it("rejects names longer than 64 chars", () => {
      const longName = "a".repeat(65);
      expect(() => worktreeUtils.validateWorktreeName(longName)).toThrow(
        "Invalid worktree name: must be 64 characters or fewer",
      );
    });

    it("rejects names with . or .. segments", () => {
      expect(() => worktreeUtils.validateWorktreeName("../escape")).toThrow(
        'must not contain "." or ".."',
      );
      expect(() => worktreeUtils.validateWorktreeName("foo/./bar")).toThrow(
        'must not contain "." or ".."',
      );
    });

    it("rejects names with invalid characters", () => {
      expect(() => worktreeUtils.validateWorktreeName("foo bar")).toThrow(
        "must be non-empty and contain only letters",
      );
      expect(() => worktreeUtils.validateWorktreeName("foo@bar")).toThrow();
    });

    it("rejects names with empty segments (leading/trailing/double slash)", () => {
      expect(() => worktreeUtils.validateWorktreeName("/foo")).toThrow();
      expect(() => worktreeUtils.validateWorktreeName("foo/")).toThrow();
      expect(() => worktreeUtils.validateWorktreeName("foo//bar")).toThrow();
    });

    it("rejects the reserved ephemeral prefix", () => {
      // The stale-worktree sweep deletes `sa-*` worktrees, so a user-chosen
      // name in that namespace would be garbage-collected out from under them.
      expect(() =>
        worktreeUtils.validateWorktreeName("sa-swift-fox-123"),
      ).toThrow('the "sa-" prefix is reserved');
      expect(() => worktreeUtils.validateWorktreeName("sa-mine")).toThrow(
        'the "sa-" prefix is reserved',
      );
    });
  });

  describe("generateWorktreeName", () => {
    it("returns a string in adjective-noun-number format", () => {
      const name = worktreeUtils.generateWorktreeName();
      expect(typeof name).toBe("string");
      expect(name).toMatch(/^[a-z]+-[a-z]+-\d{3}$/);
    });

    it("does not produce the reserved ephemeral prefix", () => {
      for (let i = 0; i < 50; i++) {
        expect(worktreeUtils.generateWorktreeName()).not.toMatch(/^sa-/);
      }
    });
  });

  describe("generateEphemeralWorktreeName", () => {
    it("prefixes the name so the sweep can recognise it", () => {
      const name = worktreeUtils.generateEphemeralWorktreeName();
      expect(name).toMatch(/^sa-[a-z]+-[a-z]+-\d{3}$/);
      expect(worktreeUtils.isEphemeralWorktreeName(name)).toBe(true);
    });
  });

  describe("isEphemeralWorktreeName", () => {
    it("accepts only the exact ephemeral shape", () => {
      expect(worktreeUtils.isEphemeralWorktreeName("sa-swift-fox-123")).toBe(
        true,
      );
    });

    it("rejects user-facing and malformed names", () => {
      for (const name of [
        "swift-fox-123", // pre-prefix ephemeral / EnterWorktree auto name
        "sa-swift-fox", // no digits
        "sa-swift-fox-1234", // digits are exactly three
        "sa-swift-fox-123/extra", // never nested
        "SA-swift-fox-123",
        "sa_mine-1",
        "narrow-quiet-glacier", // session worktree auto name
      ]) {
        expect(worktreeUtils.isEphemeralWorktreeName(name)).toBe(false);
      }
    });
  });

  describe("worktreeBranchName", () => {
    it("prefixes with worktree-", () => {
      expect(worktreeUtils.worktreeBranchName("my-feature")).toBe(
        "worktree-my-feature",
      );
    });
  });

  describe("getHeadCommit", () => {
    it("returns HEAD commit SHA", () => {
      vi.mocked(execFileSync).mockReturnValue("abc123def\n");

      const result = worktreeUtils.getHeadCommit("/test");

      expect(result).toBe("abc123def");
      expect(execFileSync).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["-C"]),
        expect.objectContaining({ encoding: "utf8" }),
      );
    });
  });

  describe("createWorktree", () => {
    beforeEach(() => {
      vi.mocked(gitUtils.getGitMainRepoRoot).mockReturnValue("/test/repo");
      vi.mocked(gitUtils.getDefaultRemoteBranch).mockReturnValue("origin/main");
      vi.mocked(execFileSync).mockReturnValue("abc123\n");
      vi.mocked(fs.existsSync).mockReturnValue(false);
    });

    it("creates a new worktree", () => {
      const result = worktreeUtils.createWorktree("my-feat", "/test");

      expect(result.name).toBe("my-feat");
      expect(result.branch).toBe("worktree-my-feat");
      expect(result.path).toBe(
        path.join("/test/repo", ".wave", "worktrees", "my-feat"),
      );
      expect(result.repoRoot).toBe("/test/repo");
      expect(result.isNew).toBe(true);
      expect(result.originalHeadCommit).toBe("abc123");
    });

    it("uses HEAD as base when baseRef is 'head'", () => {
      const result = worktreeUtils.createWorktree("my-feat", "/test", {
        baseRef: "head",
      });

      expect(result.isNew).toBe(true);
      // git worktree add -b <branch> <path> HEAD
      expect(execFileSync).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["HEAD"]),
        expect.anything(),
      );
      // Should NOT call getDefaultRemoteBranch
      expect(gitUtils.getDefaultRemoteBranch).not.toHaveBeenCalled();
    });

    it("uses origin default branch when baseRef is 'fresh'", () => {
      worktreeUtils.createWorktree("my-feat", "/test", { baseRef: "fresh" });

      expect(gitUtils.getDefaultRemoteBranch).toHaveBeenCalledWith("/test");
      expect(execFileSync).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["origin/main"]),
        expect.anything(),
      );
    });

    it("defaults to 'fresh' behavior when baseRef is undefined", () => {
      worktreeUtils.createWorktree("my-feat", "/test");

      expect(gitUtils.getDefaultRemoteBranch).toHaveBeenCalledWith("/test");
    });

    it("reuses existing worktree", () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const result = worktreeUtils.createWorktree("existing", "/test");

      expect(result.isNew).toBe(false);
      expect(execFileSync).not.toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["worktree", "add", "-b"]),
        expect.anything(),
      );
    });

    it("throws when not in a git repository", () => {
      vi.mocked(gitUtils.getGitMainRepoRoot).mockReturnValue(null as never);

      expect(() => worktreeUtils.createWorktree("feat", "/test")).toThrow(
        "Cannot create a worktree: not in a git repository",
      );
    });

    it("handles branch already exists fallback", () => {
      let callCount = 0;
      vi.mocked(execFileSync).mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // getHeadCommit
          return "abc123\n";
        }
        if (callCount === 2) {
          // First git worktree add -b fails
          const err = new Error("git error") as Error & {
            stderr?: Buffer;
          };
          err.stderr = Buffer.from("already exists");
          throw err;
        }
        // Second git worktree add (without -b) succeeds
        return "";
      });

      const result = worktreeUtils.createWorktree("feat", "/test");

      expect(result.isNew).toBe(true);
    });

    it("should fetch default branch when not found locally, then create worktree", () => {
      let callCount = 0;
      vi.mocked(execFileSync).mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // getHeadCommit
          return "abc123\n";
        }
        if (callCount === 2) {
          // First git worktree add -b fails — branch not fetched
          const err = new Error("git error") as Error & {
            stderr?: Buffer;
          };
          err.stderr = Buffer.from("not a valid object name");
          throw err;
        }
        if (callCount === 3) {
          // git fetch origin main succeeds
          return "";
        }
        // Retry git worktree add -b succeeds
        return "";
      });

      const result = worktreeUtils.createWorktree("feat", "/test");

      expect(result.isNew).toBe(true);
      expect(result.originalHeadCommit).toBe("abc123");
      expect(execFileSync).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["fetch", "origin", "main"]),
        expect.anything(),
      );
    });

    it("should fall back to HEAD when fetch also fails", () => {
      let callCount = 0;
      vi.mocked(execFileSync).mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // getHeadCommit
          return "abc123\n";
        }
        if (callCount === 2) {
          // First git worktree add -b fails
          const err = new Error("git error") as Error & {
            stderr?: Buffer;
          };
          err.stderr = Buffer.from("not a valid object name");
          throw err;
        }
        if (callCount === 3) {
          // git fetch origin main fails
          throw new Error("fetch failed");
        }
        // git worktree add -b ... HEAD succeeds
        return "";
      });

      const result = worktreeUtils.createWorktree("feat", "/test");

      expect(result.isNew).toBe(true);
      expect(execFileSync).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining([
          "worktree",
          "add",
          "-b",
          "worktree-feat",
          "HEAD",
        ]),
        expect.anything(),
      );
    });

    it("should throw when both fetch and HEAD fallback fail", () => {
      let callCount = 0;
      vi.mocked(execFileSync).mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // getHeadCommit
          return "abc123\n";
        }
        if (callCount === 2) {
          // First git worktree add -b fails
          const err = new Error("git error") as Error & {
            stderr?: Buffer;
          };
          err.stderr = Buffer.from("not a valid object name");
          throw err;
        }
        if (callCount === 3) {
          // git fetch origin main fails
          throw new Error("fetch failed");
        }
        // git worktree add -b ... HEAD also fails
        throw new Error("HEAD fallback failed");
      });

      expect(() => worktreeUtils.createWorktree("feat", "/test")).toThrow(
        "Failed to create worktree",
      );
    });

    it("should NOT attempt fetch when baseRef is 'head' and creation fails", () => {
      let callCount = 0;
      vi.mocked(execFileSync).mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // getHeadCommit
          return "abc123\n";
        }
        if (callCount === 2) {
          // git worktree add -b ... HEAD fails
          const err = new Error("git error") as Error & {
            stderr?: Buffer;
          };
          err.stderr = Buffer.from("not a valid object name");
          throw err;
        }
        return "";
      });

      expect(() =>
        worktreeUtils.createWorktree("feat", "/test", { baseRef: "head" }),
      ).toThrow("Failed to create worktree");
      // Should not call git fetch
      expect(execFileSync).not.toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["fetch"]),
        expect.anything(),
      );
    });
  });

  describe("removeWorktree", () => {
    const REPO_ROOT = path.resolve("/test/repo");
    const WORKTREE_PATH = path.join(REPO_ROOT, ".wave", "worktrees", "feat");
    const GIT_DIR = path.join(REPO_ROOT, ".git", "worktrees", "feat");
    /** git's back-pointer: the file that makes this entry *this* worktree's */
    const GITDIR_FILE = path.join(GIT_DIR, "gitdir");
    const DOT_GIT = path.join(WORKTREE_PATH, ".git");
    const INFO = {
      name: "feat",
      path: WORKTREE_PATH,
      branch: "worktree-feat",
      repoRoot: REPO_ROOT,
      isNew: true,
    };
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    function failWith(code: string) {
      return Object.assign(new Error(`${code}: mocked failure`), { code });
    }

    /**
     * Point every fs call at `fakeFs`. Installed per test rather than in the
     * module factory so no other suite can leave a stale implementation behind.
     */
    function installFakeFs() {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const key = fakeFs.key(p);
        return (
          fakeFs.files.has(key) ||
          fakeFs.dirs.has(key) ||
          fakeFs.children.has(key) ||
          fakeFs.links.has(key)
        );
      });
      vi.mocked(fs.readFileSync).mockImplementation(((
        p: string,
        encoding?: string,
      ) => {
        const content = fakeFs.files.get(fakeFs.key(p));
        if (content === undefined) throw failWith("ENOENT");
        return encoding ? content : Buffer.from(content);
      }) as unknown as typeof fs.readFileSync);
      // The drop vet lstats for a git dir's own files, and counts "could not be
      // checked" as present — so it has to probe the fake tree, not answer
      // `undefined` (= every entry present, so every drop refused).
      vi.mocked(fs.lstatSync).mockImplementation(((p: string) => {
        const key = fakeFs.key(p);
        if (fakeFs.links.has(key)) {
          return {
            isSymbolicLink: () => true,
            isDirectory: () => false,
            isFile: () => false,
          };
        }
        if (fakeFs.files.has(key)) {
          return {
            isSymbolicLink: () => false,
            isDirectory: () => false,
            isFile: () => true,
          };
        }
        if (fakeFs.dirs.has(key) || fakeFs.children.has(key)) {
          return {
            isSymbolicLink: () => false,
            isDirectory: () => true,
            isFile: () => false,
          };
        }
        throw failWith("ENOENT");
      }) as unknown as typeof fs.lstatSync);
      // The delete itself walks the tree through `fs.promises` (it runs inside
      // the long-lived `wave --stdio` process, so it must not block the event
      // loop); `readdirSync` survives only for `describeWorktreeResidue`, which
      // reads one level to say what a failed removal left behind.
      vi.mocked(fs.readdirSync).mockImplementation(((p: string) => {
        return fakeEntries(p).map((entry) => entry.name);
      }) as unknown as typeof fs.readdirSync);
      vi.mocked(fs.promises.readdir).mockImplementation((async (
        p: string,
        options?: { withFileTypes?: boolean },
      ) => {
        const entries = fakeEntries(p);
        if (options?.withFileTypes) return direntsOf(entries);
        return entries.map((entry) => entry.name);
      }) as unknown as typeof fs.promises.readdir);
      vi.mocked(fs.promises.rm).mockImplementation((async (p: string) => {
        const key = fakeFs.key(p);
        if (fakeFs.rmError) throw fakeFs.rmError;
        fakeFs.ops.push(`rm:${key}`);
        fakeFs.dirs.delete(key);
        fakeFs.children.delete(key);
        fakeFs.links.delete(key);
        for (const file of [...fakeFs.files.keys()]) {
          if (file === key || /^[\\/]/.test(file.slice(key.length))) {
            fakeFs.files.delete(file);
          }
        }
      }) as unknown as typeof fs.promises.rm);
      vi.mocked(fs.promises.unlink).mockImplementation((async (p: string) => {
        const key = fakeFs.key(p);
        if (fakeFs.unlinkError) throw fakeFs.unlinkError;
        // A junction is a directory reparse point: unlink does not remove it.
        if (fakeFs.links.has(key)) throw failWith("EPERM");
        if (!fakeFs.files.has(key)) throw failWith("ENOENT");
        fakeFs.files.delete(key);
        fakeFs.ops.push(`unlink:${key}`);
      }) as unknown as typeof fs.promises.unlink);
      vi.mocked(fs.promises.rmdir).mockImplementation((async (p: string) => {
        const key = fakeFs.key(p);
        if (!fakeFs.links.has(key)) throw failWith("ENOTEMPTY");
        fakeFs.links.delete(key);
        fakeFs.ops.push(`rmdir:${key}`);
      }) as unknown as typeof fs.promises.rmdir);
      vi.mocked(fs.promises.writeFile).mockImplementation((async (
        p: string,
        content: unknown,
      ) => {
        const key = fakeFs.key(p);
        fakeFs.files.set(key, String(content));
        fakeFs.written.push({ file: key, content });
        fakeFs.ops.push(`write:${key}`);
      }) as unknown as typeof fs.promises.writeFile);
    }

    /** `readdir` on the fake tree, with the ENOENT a real one would raise. */
    function fakeEntries(p: string): Array<{
      name: string;
      link: boolean;
      dir: boolean;
    }> {
      const entries = fakeFs.children.get(fakeFs.key(p));
      if (entries === undefined) throw failWith("ENOENT");
      return entries;
    }

    /** The same entries in the shape `withFileTypes` hands back. */
    function direntsOf(
      entries: Array<{ name: string; link: boolean; dir: boolean }>,
    ) {
      return entries.map((entry) => ({
        name: entry.name,
        isSymbolicLink: () => entry.link,
        isDirectory: () => entry.dir,
        isFile: () => !entry.dir && !entry.link,
      }));
    }

    /** A linked worktree of REPO_ROOT that git still registers. */
    function givenRegisteredWorktree() {
      fakeFs.dirs.add(WORKTREE_PATH);
      fakeFs.dirs.add(GIT_DIR);
      fakeFs.files.set(DOT_GIT, `gitdir: ${GIT_DIR}\n`);
      fakeFs.files.set(GITDIR_FILE, DOT_GIT);
      fakeFs.children.set(WORKTREE_PATH, []);
    }

    /** The same, with real content standing in for the tree to delete. */
    function givenWorktreeWithContent(...names: string[]) {
      givenRegisteredWorktree();
      fakeFs.children.set(
        WORKTREE_PATH,
        names.map((name) => ({
          name,
          link: false,
          dir: !name.includes("."),
        })),
      );
      return names.map((name) => path.join(WORKTREE_PATH, name));
    }

    /**
     * Fail the final shell delete only, leaving the per-entry content deletes
     * working. The two failure points now sit on opposite sides of the `.git`
     * unlink, so a test has to be able to reach them separately.
     */
    function failShellDelete(code: string) {
      const removeEntry = vi.mocked(fs.promises.rm).getMockImplementation()!;
      vi.mocked(fs.promises.rm).mockImplementation((async (p, options) => {
        if (fakeFs.key(String(p)) === WORKTREE_PATH) throw failWith(code);
        await removeEntry(p, options);
      }) as typeof fs.promises.rm);
    }

    /** Fail the content delete of one entry; every other entry still goes. */
    function failRmOf(target: string, code: string) {
      const removeEntry = vi.mocked(fs.promises.rm).getMockImplementation()!;
      vi.mocked(fs.promises.rm).mockImplementation((async (p, options) => {
        if (fakeFs.key(String(p)) === target) throw failWith(code);
        await removeEntry(p, options);
      }) as typeof fs.promises.rm);
    }
    /** Fail `unlink` for one path only; every other unlink still works. */
    function failUnlinkOf(target: string, code: string) {
      const unlink = vi.mocked(fs.promises.unlink).getMockImplementation()!;
      vi.mocked(fs.promises.unlink).mockImplementation((async (p: string) => {
        if (fakeFs.key(p) === target) throw failWith(code);
        await unlink(p);
      }) as unknown as typeof fs.promises.unlink);
    }

    /** Git subcommands issued, in order — `["worktree prune", "branch -D x"]`. */
    function gitOps(): string[] {
      return vi
        .mocked(execFileSync)
        .mock.calls.map(([, args]) => (args as string[]).join(" "));
    }

    beforeEach(() => {
      fakeFs.reset();
      installFakeFs();
      vi.mocked(execFileSync).mockReturnValue("");
      vi.mocked(fs.realpathSync).mockImplementation((p) => String(p));
      setGlobalLogger(logger);
    });

    afterEach(() => {
      clearGlobalLogger();
    });

    it("deletes the contents before detaching the pointer, then removes the shell, then prunes and deletes the branch", async () => {
      const [srcPath, pkgPath] = givenWorktreeWithContent(
        "src",
        "package.json",
      );

      await worktreeUtils.removeWorktree(INFO);

      // The order IS the implementation. The long, failure-prone pass (the tree
      // contents) runs while `.git` is still on disk, so git keeps registering
      // the worktree; the pointer only goes for the two microsecond-scale steps
      // that follow. The previous implementation unlinked the pointer first, and
      // before that ran `git worktree remove --force` here instead.
      expect(fakeFs.ops).toEqual([
        `rm:${srcPath}`,
        `rm:${pkgPath}`,
        `unlink:${DOT_GIT}`,
        `rm:${WORKTREE_PATH}`,
      ]);
      expect(
        gitOps().filter((op) => op.includes("worktree remove")),
      ).toHaveLength(0);
      // prune has to run before branch -D: git refuses to delete a branch a
      // still-registered worktree has checked out.
      expect(gitOps()).toEqual(["worktree prune", "branch -D worktree-feat"]);
      expect(vi.mocked(fs.promises.rm)).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ recursive: true, force: true }),
      );
    });

    it("leaves .git and the registration alone when the content pass deleted nothing", async () => {
      // The fail-closed half of the rule. The content pass is where a held file
      // fails it, and its job is to delete things — if it could not take a
      // single entry, the directory is still an intact checkout, so git has
      // every reason to keep registering it (Claude Code's `D.deleted` guard).
      givenWorktreeWithContent("src");
      const original = fakeFs.files.get(DOT_GIT);
      fakeFs.rmError = failWith("EPERM");

      await expect(worktreeUtils.removeWorktree(INFO)).resolves.toBeUndefined();

      expect(fakeFs.ops).toEqual([]);
      expect(fakeFs.files.get(DOT_GIT)).toBe(original);
      expect(fakeFs.files.get(GITDIR_FILE)).toBe(DOT_GIT);
      // Nothing written back: the pointer never left the disk.
      expect(fakeFs.written).toEqual([]);
      // No prune either — that is what would deregister the worktree git still
      // has every reason to keep.
      expect(gitOps()).toEqual([]);
      // EPERM is translated, not just passed through: the errno alone tells a
      // user nothing about what to close.
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "nothing was deleted, so git still registers this worktree",
        ),
        expect.objectContaining({
          stage: "delete contents",
          deletedEntries: 0,
          reason: expect.stringContaining("one of the worktree's files open"),
        }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("keeping worktree-feat"),
        expect.anything(),
      );
    });

    it("drops git's registration when the content pass deleted part of the tree before failing", async () => {
      // Issue #3280's headline. The pass deleted an entry and then hit a held
      // file, so the directory is not a checkout any more: keeping the
      // registration would leave `git worktree list` listing a worktree nobody
      // can open — forever — and `git branch -D` refusing its branch (checked
      // against real git: the entry outlives the directory and only `prune`
      // drops it). Claude Code drops it in exactly this place
      // (`deregisterIfStopped`).
      const [srcPath, pkgPath] = givenWorktreeWithContent("src", "pkg.json");
      failRmOf(pkgPath, "EPERM");

      await expect(worktreeUtils.removeWorktree(INFO)).resolves.toBeUndefined();

      // The entry that went, git's back-pointer, then the now-dead gitfile.
      expect(fakeFs.ops).toEqual([
        `rm:${srcPath}`,
        `unlink:${GITDIR_FILE}`,
        `unlink:${DOT_GIT}`,
      ]);
      // prune is what removes the bookkeeping dir git no longer points at.
      expect(gitOps()).toEqual(["worktree prune"]);
      // The branch is kept: what is left of the directory may still be work.
      expect(gitOps()).not.toContain("branch -D worktree-feat");
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("its git registration was dropped"),
        expect.objectContaining({
          stage: "delete contents",
          deletedEntries: 1,
          registrationDropped: true,
        }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("keeping worktree-feat"),
        expect.anything(),
      );
    });

    it("names the entry the content pass died on, and what it is on disk", async () => {
      // The errno is the same for every held file, so it cannot say what a later
      // diagnosis needs: which entry stopped the pass, and whether that entry is
      // pnpm's junction tree (node_modules), ordinary content, or a plain file.
      givenWorktreeWithContent("src", "node_modules");
      const nodeModules = path.join(WORKTREE_PATH, "node_modules");
      fakeFs.links.add(nodeModules);
      failRmOf(nodeModules, "EPERM");

      await worktreeUtils.removeWorktree(INFO);

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("its git registration was dropped"),
        expect.objectContaining({
          deletedEntries: 1,
          failedEntry: "node_modules",
          failedEntryKind: "reparse-point",
        }),
      );
    });

    it("keeps the registration when it cannot be proved to be this worktree's", async () => {
      // Fail-closed: the entry's `gitdir` names a different worktree, i.e. this
      // name was reused. Dropping it would deregister somebody else's checkout,
      // so the delete is reported and the registration left alone.
      const [srcPath, pkgPath] = givenWorktreeWithContent("src", "pkg.json");
      const elsewhere = path.join(
        REPO_ROOT,
        ".wave",
        "worktrees",
        "other",
        ".git",
      );
      fakeFs.files.set(GITDIR_FILE, elsewhere);
      failRmOf(pkgPath, "EPERM");

      await worktreeUtils.removeWorktree(INFO);

      expect(fakeFs.ops).toEqual([`rm:${srcPath}`]);
      expect(fakeFs.files.get(GITDIR_FILE)).toBe(elsewhere);
      expect(gitOps()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("could not be dropped"),
        expect.objectContaining({
          registrationDropped: false,
          registrationKeptBecause: expect.stringContaining(
            "not at this worktree",
          ),
        }),
      );
    });

    it("uses an extended-length path for every delete on Windows", async () => {
      givenWorktreeWithContent("node_modules");

      await worktreeUtils.removeWorktree(INFO);

      const rmPaths = vi
        .mocked(fs.promises.rm)
        .mock.calls.map(([p]) => String(p));
      // The per-entry content deletes and the shell delete alike: the entries
      // are where the longest paths live.
      expect(rmPaths).toHaveLength(2);
      for (const rmPath of rmPaths) {
        if (process.platform === "win32") {
          expect(rmPath).toMatch(/^\\\\\?\\/);
        } else {
          expect(rmPath.startsWith(WORKTREE_PATH)).toBe(true);
        }
      }
    });

    it("drops the registration and keeps the branch when the shell delete fails", async () => {
      givenWorktreeWithContent("src");
      // The content pass and the pointer unlink succeed; only the removal of the
      // now-empty directory fails. What is left is an empty shell — not a
      // checkout — so git must stop registering it.
      failShellDelete("EPERM");

      await expect(worktreeUtils.removeWorktree(INFO)).resolves.toBeUndefined();

      expect(fakeFs.ops).toEqual([
        `rm:${path.join(WORKTREE_PATH, "src")}`,
        `unlink:${DOT_GIT}`,
        `unlink:${GITDIR_FILE}`,
      ]);
      // Nothing is written back: putting the gitfile back would tell git a
      // checkout lives in an empty directory, which is the #3280 residue.
      expect(fakeFs.written).toEqual([]);
      expect(gitOps()).toEqual(["worktree prune"]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to remove worktree directory"),
        expect.objectContaining({
          reason: expect.stringContaining("one of the worktree's files open"),
          registrationDropped: true,
        }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("keeping worktree-feat"),
        expect.anything(),
      );
    });

    it("refuses to drop a registration that holds a git directory's own files", async () => {
      // `worktrees/<entry>` is bookkeeping, not a repository — but something put
      // a repository's own files in there (a hand-made git dir). Deleting its
      // `gitdir` would discard that, so the vet refuses and says why.
      givenWorktreeWithContent("src");
      fakeFs.dirs.add(path.join(GIT_DIR, "objects"));
      failShellDelete("EBUSY");

      await worktreeUtils.removeWorktree(INFO);

      // The pointer went (that step precedes the vet), the entry did not.
      expect(fakeFs.ops).toEqual([
        `rm:${path.join(WORKTREE_PATH, "src")}`,
        `unlink:${DOT_GIT}`,
      ]);
      expect(fakeFs.files.has(GITDIR_FILE)).toBe(true);
      expect(gitOps()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to remove worktree directory"),
        expect.objectContaining({
          registrationDropped: false,
          registrationKeptBecause: expect.stringContaining("objects"),
        }),
      );
    });

    it("refuses a worktree git was told to lock", async () => {
      givenRegisteredWorktree();
      fakeFs.files.set(
        path.join(GIT_DIR, "locked"),
        "in use by a long build\n",
      );

      await worktreeUtils.removeWorktree(INFO);

      expect(fakeFs.ops).toEqual([]);
      expect(gitOps()).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("git worktree unlock"),
        expect.objectContaining({ refusal: "locked" }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("in use by a long build"),
        expect.anything(),
      );
    });

    it("refuses a directory whose .git points at another repo", async () => {
      // An independent clone: its `.git` holds the only copy of its history, so
      // removing the directory would destroy the repository.
      fakeFs.dirs.add(WORKTREE_PATH);
      fakeFs.files.set(
        DOT_GIT,
        `gitdir: ${path.join(path.resolve("/elsewhere/clone"), ".git")}\n`,
      );
      fakeFs.children.set(WORKTREE_PATH, []);

      await worktreeUtils.removeWorktree(INFO);

      expect(fakeFs.ops).toEqual([]);
      expect(gitOps()).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("does not point into this repo"),
        expect.anything(),
      );
    });

    it("refuses the main working tree", async () => {
      fakeFs.dirs.add(REPO_ROOT);

      await worktreeUtils.removeWorktree({ ...INFO, path: REPO_ROOT });

      expect(fakeFs.ops).toEqual([]);
      expect(gitOps()).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("main working tree"),
        expect.anything(),
      );
    });

    it("refuses a .git that is not a gitfile at all", async () => {
      fakeFs.dirs.add(WORKTREE_PATH);
      fakeFs.files.set(DOT_GIT, "garbage");
      fakeFs.children.set(WORKTREE_PATH, []);

      await worktreeUtils.removeWorktree(INFO);

      expect(fakeFs.ops).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("its .git pointer is unusable"),
        expect.anything(),
      );
    });

    it("deletes a directory whose .git is already gone as a plain leftover", async () => {
      // A previous cleanup already removed the pointer: git has no usable
      // registration of this directory any more, so there is nothing to unlink
      // and nothing to vet — it is just files.
      fakeFs.dirs.add(WORKTREE_PATH);
      fakeFs.children.set(WORKTREE_PATH, [
        { name: "src", link: false, dir: true },
      ]);

      await worktreeUtils.removeWorktree(INFO);

      expect(fakeFs.ops).toEqual([
        `rm:${path.join(WORKTREE_PATH, "src")}`,
        `rm:${WORKTREE_PATH}`,
      ]);
      expect(gitOps()).toEqual(["worktree prune", "branch -D worktree-feat"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("plain leftover"),
        expect.anything(),
      );
    });

    it("still deletes the branch when the directory is already gone", async () => {
      // Idempotent: a repeated removal finds no directory but must not leave
      // the branch behind.
      await worktreeUtils.removeWorktree(INFO);

      expect(fakeFs.ops).toEqual([]);
      expect(gitOps()).toEqual(["worktree prune", "branch -D worktree-feat"]);
    });

    it("keeps the branch when the directory survives a successful delete", async () => {
      givenRegisteredWorktree();
      // rmSync reports success but the directory is still listed afterwards
      // (something re-created it): the branch is the only ref back to its work.
      fakeFs.dirs.add(WORKTREE_PATH);
      fakeFs.children.set(WORKTREE_PATH, []);
      vi.mocked(fs.promises.rm).mockImplementation((async () => {
        fakeFs.ops.push(`rm:${WORKTREE_PATH}`);
      }) as unknown as typeof fs.promises.rm);

      await worktreeUtils.removeWorktree(INFO);

      expect(gitOps()).toEqual(["worktree prune"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("keeping worktree-feat"),
        expect.anything(),
      );
    });

    it("aborts the shell delete and drops the registration when .git cannot be unlinked", async () => {
      const [srcPath] = givenWorktreeWithContent("src");
      failUnlinkOf(DOT_GIT, "EPERM");

      await worktreeUtils.removeWorktree(INFO);

      // The content pass ran — it is the one that has to run with the pointer in
      // place — but the shell delete did not: deleting the directory with a live
      // registration would leave a dangling entry, exactly the half-state this
      // rework exists to remove. The registration still goes, because the tree
      // it registered has already been emptied.
      expect(fakeFs.ops).toEqual([`rm:${srcPath}`, `unlink:${GITDIR_FILE}`]);
      expect(fakeFs.written).toEqual([]);
      expect(gitOps()).toEqual(["worktree prune"]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("could not detach its .git"),
        expect.objectContaining({
          stage: "unlink .git",
          registrationDropped: true,
        }),
      );
    });

    it("treats an already-unlinked .git as nothing left to drop", async () => {
      // present at the pre-check read, gone by the time we unlink it
      givenRegisteredWorktree();
      vi.mocked(fs.promises.unlink).mockImplementation((async (p: string) => {
        fakeFs.files.delete(fakeFs.key(p));
        throw failWith("ENOENT");
      }) as unknown as typeof fs.promises.unlink);
      failShellDelete("EBUSY");

      await worktreeUtils.removeWorktree(INFO);

      // Without the gitfile there is no entry to vet, and git still lists the
      // stale one until it is pruned (verified against real git: it shows up as
      // "prunable", and `branch -D` keeps refusing the branch it names). So the
      // caller prunes rather than reporting a failed drop.
      expect(fakeFs.written).toEqual([]);
      expect(gitOps()).toEqual(["worktree prune"]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to remove worktree directory"),
        expect.objectContaining({ registrationDropped: true }),
      );
    });

    it.runIf(process.platform === "win32")(
      "unlinks junctions before the delete so rmSync sees plain directories",
      async () => {
        givenRegisteredWorktree();
        const nodeModules = path.join(WORKTREE_PATH, "node_modules");
        const pnpmLink = path.join(nodeModules, "deps", "foo");
        fakeFs.children.set(WORKTREE_PATH, [
          { name: "node_modules", link: false, dir: true },
        ]);
        fakeFs.children.set(nodeModules, [
          { name: "deps", link: false, dir: true },
        ]);
        fakeFs.children.set(path.join(nodeModules, "deps"), [
          { name: "foo", link: true, dir: false },
        ]);
        fakeFs.links.add(pnpmLink);

        await worktreeUtils.removeWorktree(INFO);

        // The junction is gone before the content delete starts — that pass is
        // the one that cannot remove them on Windows.
        expect(fakeFs.ops).toEqual([
          `rmdir:${pnpmLink}`,
          `rm:${nodeModules}`,
          `unlink:${DOT_GIT}`,
          `rm:${WORKTREE_PATH}`,
        ]);
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining("reparse points"),
          expect.objectContaining({ unlinked: 1 }),
        );
      },
    );

    it.runIf(process.platform === "win32")(
      "names an unremovable junction in the failure log",
      async () => {
        givenRegisteredWorktree();
        const stuck = path.join(WORKTREE_PATH, "locked-link");
        fakeFs.children.set(WORKTREE_PATH, [
          { name: "locked-link", link: true, dir: false },
        ]);
        fakeFs.links.add(stuck);
        // Neither unlink nor rmdir can take it (a real junction in use).
        vi.mocked(fs.promises.rmdir).mockImplementation((async () => {
          throw failWith("EBUSY");
        }) as unknown as typeof fs.promises.rmdir);
        fakeFs.rmError = failWith("ENOTEMPTY");

        await worktreeUtils.removeWorktree(INFO);

        // A junction that cannot be replaced fails the *content* pass, which is
        // the one that runs with `.git` still in place — and it deleted nothing,
        // so the worktree stays registered.
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining("nothing was deleted"),
          expect.objectContaining({
            reason: expect.stringContaining(`could not be removed: ${stuck}`),
          }),
        );
      },
    );

    it("transfers the extended-length-path note for ENAMETOOLONG", async () => {
      givenRegisteredWorktree();
      fakeFs.rmError = failWith("ENAMETOOLONG");

      await worktreeUtils.removeWorktree(INFO);

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to remove worktree directory"),
        expect.objectContaining({
          reason: expect.stringContaining("extended-length"),
        }),
      );
    });

    // Nested: the outcome text is a probe of the same directory, so it runs on
    // the same fake filesystem and its helpers.
    describe("describeWorktreeRemovalOutcome", () => {
      const OUTCOME = {
        worktreePath: WORKTREE_PATH,
        repoRoot: REPO_ROOT,
        branch: "worktree-feat",
      };

      /** The text a caller prints when the removal returned "not gone". */
      function outcomeFor(overrides: Partial<typeof OUTCOME> = {}): string {
        return worktreeRemoval.describeWorktreeRemovalOutcome({
          ...OUTCOME,
          ...overrides,
        });
      }

      it("says the main working tree was left alone, with no cleanup command", () => {
        fakeFs.dirs.add(REPO_ROOT);

        const text = outcomeFor({ worktreePath: REPO_ROOT });

        expect(text).toContain("main working tree");
        expect(text).toContain("nothing was deleted");
        // The whole point: no destructive advice for something that is not a
        // worktree at all.
        expect(text).not.toContain("rm -rf");
        expect(text).not.toContain("branch -D");
      });

      it("refuses to advise deleting a directory that is its own repository", () => {
        // `.git` as a *directory*: an independent clone, whose objects and
        // history exist only there.
        fakeFs.dirs.add(WORKTREE_PATH);
        fakeFs.dirs.add(path.join(WORKTREE_PATH, ".git"));

        const text = outcomeFor();

        expect(text).toContain("independent repository");
        expect(text).toContain("deleting it would destroy the repository");
        expect(text).not.toContain("Clean up manually");
        expect(text).not.toContain("branch -D");
      });

      it("treats a gitfile pointing outside this repo as an independent repository", () => {
        fakeFs.dirs.add(WORKTREE_PATH);
        fakeFs.files.set(
          DOT_GIT,
          `gitdir: ${path.join(path.resolve("/somewhere/else"), ".git")}\n`,
        );

        const text = outcomeFor();

        expect(text).toContain("independent repository");
        expect(text).toContain("deleting it would destroy the repository");
        expect(text).not.toContain("Clean up manually");
      });

      it("names the lock reason and offers unlock instead of rm", () => {
        givenRegisteredWorktree();
        fakeFs.files.set(
          path.join(GIT_DIR, "locked"),
          "in use by a long build\n",
        );

        const text = outcomeFor();

        expect(text).toContain("is locked (in use by a long build)");
        expect(text).toContain(`git worktree unlock ${WORKTREE_PATH}`);
        // Bypassing the lock would leave the registration dangling.
        expect(text).not.toContain("rm -rf");
        expect(text).not.toContain("branch -D");
      });

      it("does not advise deleting a directory it could not verify", () => {
        fakeFs.dirs.add(WORKTREE_PATH);
        fakeFs.files.set(DOT_GIT, "not a gitfile at all\n");

        const text = outcomeFor();

        expect(text).toContain("could not verify");
        expect(text).not.toContain("rm -rf");
        expect(text).not.toContain("branch -D");
      });

      it("keeps the manual-cleanup wording for a genuine delete failure", () => {
        // A directory of this repo that a refused vet could not deregister (or
        // one whose registration is still wanted): a real leftover, so both
        // commands are right — `rm -rf` the files git no longer tracks, then the
        // branch git kept for them.
        givenRegisteredWorktree();

        const text = outcomeFor();

        expect(text).toBe(
          `Worktree directory survived at ${WORKTREE_PATH}; kept branch ` +
            `worktree-feat so any work left in it is still reachable by name\n` +
            `Clean up manually: rm -rf ${WORKTREE_PATH} && git -C ` +
            `${REPO_ROOT} branch -D worktree-feat`,
        );
      });

      it("drops the branch command when the caller could not name a branch", () => {
        givenRegisteredWorktree();

        const text = outcomeFor({ branch: "" });

        expect(text).toContain("kept every branch");
        expect(text).toContain(`Clean up manually: rm -rf ${WORKTREE_PATH}`);
        expect(text).not.toContain("branch -D");
      });
    });
  });

  describe("validateWorktreeRemovalPath", () => {
    const worktreePath = "/test/repo/.wave/worktrees/feat";

    it("accepts an existing path inside the repo root", () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isSymbolicLink: () => false,
      } as unknown as ReturnType<typeof fs.lstatSync>);
      vi.mocked(fs.realpathSync).mockImplementation((p) => p.toString());

      expect(() =>
        worktreeUtils.validateWorktreeRemovalPath(worktreePath, "/test/repo"),
      ).not.toThrow();
    });

    it("accepts a missing path inside the repo root (already-removed worktree)", () => {
      vi.mocked(fs.lstatSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });
      vi.mocked(fs.realpathSync).mockImplementation((p) => {
        const s = p.toString();
        if (s === worktreePath) {
          throw new Error("ENOENT");
        }
        return s;
      });

      // Best-effort/idempotent removal: a worktree that is already gone is fine
      expect(() =>
        worktreeUtils.validateWorktreeRemovalPath(worktreePath, "/test/repo"),
      ).not.toThrow();
    });

    it("rejects a symlink as the final path component", () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isSymbolicLink: () => true,
      } as unknown as ReturnType<typeof fs.lstatSync>);

      expect(() =>
        worktreeUtils.validateWorktreeRemovalPath(worktreePath, "/test/repo"),
      ).toThrow(/symlink/);
    });

    it("rejects an existing path outside the repo root", () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isSymbolicLink: () => false,
      } as unknown as ReturnType<typeof fs.lstatSync>);
      vi.mocked(fs.realpathSync).mockImplementation((p) => p.toString());

      expect(() =>
        worktreeUtils.validateWorktreeRemovalPath("/etc/passwd", "/test/repo"),
      ).toThrow(/outside repo root/);
    });

    it("rejects a missing path whose nearest existing ancestor escapes the repo root", () => {
      vi.mocked(fs.lstatSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });
      vi.mocked(fs.realpathSync).mockImplementation((p) => {
        const s = p.toString();
        if (s === "/etc/evil") {
          throw new Error("ENOENT");
        }
        return s;
      });

      expect(() =>
        worktreeUtils.validateWorktreeRemovalPath("/etc/evil", "/test/repo"),
      ).toThrow(/outside repo root/);
    });

    it("rejects a path escaping the repo root via ..", () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isSymbolicLink: () => false,
      } as unknown as ReturnType<typeof fs.lstatSync>);
      vi.mocked(fs.realpathSync).mockImplementation((p) => p.toString());

      expect(() =>
        worktreeUtils.validateWorktreeRemovalPath(
          "/test/repo/../outside",
          "/test/repo",
        ),
      ).toThrow(/outside repo root/);
    });
  });

  describe("countWorktreeChanges", () => {
    it("returns changed files and commits", () => {
      vi.mocked(execFileSync)
        .mockReturnValueOnce("M file1.txt\n?? file2.txt\n") // status
        .mockReturnValueOnce("3\n"); // rev-list

      const result = worktreeUtils.countWorktreeChanges(
        "/test/worktree",
        "abc123",
      );

      expect(result).toEqual({ changedFiles: 2, commits: 3 });
    });

    it("returns null when originalHeadCommit is undefined", () => {
      vi.mocked(execFileSync).mockReturnValueOnce("\n"); // empty status

      const result = worktreeUtils.countWorktreeChanges(
        "/test/worktree",
        undefined,
      );

      expect(result).toBeNull();
    });

    it("returns null when git commands fail", () => {
      vi.mocked(execFileSync).mockImplementation(() => {
        throw new Error("git error");
      });

      const result = worktreeUtils.countWorktreeChanges(
        "/test/worktree",
        "abc123",
      );

      expect(result).toBeNull();
    });

    it("returns 0 commits for clean worktree", () => {
      vi.mocked(execFileSync)
        .mockReturnValueOnce("") // no changes
        .mockReturnValueOnce("0\n"); // no commits

      const result = worktreeUtils.countWorktreeChanges(
        "/test/worktree",
        "abc123",
      );

      expect(result).toEqual({ changedFiles: 0, commits: 0 });
    });
  });

  describe("performPostCreationSetup", () => {
    it("should copy settings.local.json into the worktree when present", async () => {
      mockReadFile({
        [path.join("/repo/root", ".wave", "settings.local.json")]:
          '{"model":"claude"}',
      });

      await worktreeUtils.performPostCreationSetup(
        "/repo/root/.wave/worktrees/my-feat",
        "/repo/root",
      );

      expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledWith(
        path.join(
          "/repo/root/.wave/worktrees/my-feat",
          ".wave",
          "settings.local.json",
        ),
        '{"model":"claude"}',
      );
    });

    it("should not copy settings.local.json when the main repo lacks it", async () => {
      await worktreeUtils.performPostCreationSetup(
        "/repo/root/.wave/worktrees/my-feat",
        "/repo/root",
      );

      expect(vi.mocked(fs.promises.writeFile)).not.toHaveBeenCalled();
      expect(gitCallsWith(["ls-files"])).toHaveLength(0);
    });

    it("should copy matched files and skip unmatched ones", async () => {
      mockReadFile({
        [path.join("/repo/root", ".worktreeinclude")]:
          "dist/\n*.env\n!prod.env\nconfig/secret.key\n",
      });
      git.handler = (_cmd, args) => {
        if (args[0] === "ls-files") {
          return {
            stdout:
              "dist/\n.env\nprod.env\nconfig/secret.key\nconfig/other.key\n",
            stderr: "",
          };
        }
        throw new Error("unexpected git call: " + args.join(" "));
      };

      await worktreeUtils.performPostCreationSetup(
        "/repo/root/.wave/worktrees/my-feat",
        "/repo/root",
      );

      // dist/ matches the dir-only pattern -> copied wholesale
      expect(vi.mocked(fs.promises.cp)).toHaveBeenCalledWith(
        path.join("/repo/root", "dist"),
        path.join("/repo/root/.wave/worktrees/my-feat", "dist"),
        { recursive: true },
      );
      // .env matches *.env at any level
      expect(vi.mocked(fs.promises.copyFile)).toHaveBeenCalledWith(
        path.join("/repo/root", ".env"),
        path.join("/repo/root/.wave/worktrees/my-feat", ".env"),
      );
      // prod.env excluded by the later !prod.env negation
      expect(vi.mocked(fs.promises.copyFile)).not.toHaveBeenCalledWith(
        path.join("/repo/root", "prod.env"),
        expect.anything(),
      );
      // config/secret.key matches its literal pattern
      expect(vi.mocked(fs.promises.copyFile)).toHaveBeenCalledWith(
        path.join("/repo/root", "config", "secret.key"),
        path.join("/repo/root/.wave/worktrees/my-feat", "config", "secret.key"),
      );
      // config/other.key does not match any pattern
      expect(vi.mocked(fs.promises.copyFile)).not.toHaveBeenCalledWith(
        path.join("/repo/root", "config", "other.key"),
        expect.anything(),
      );
      // no dirs needed expansion -> exactly one ls-files call
      expect(gitCallsWith(["ls-files"])).toHaveLength(1);
    });

    it("should expand collapsed dirs whose contents match patterns", async () => {
      mockReadFile({
        [path.join("/repo/root", ".worktreeinclude")]:
          "config/secrets/api.key\n",
      });
      let lsCalls = 0;
      git.handler = (_cmd, args) => {
        if (args[0] === "ls-files") {
          lsCalls++;
          if (lsCalls === 1) {
            return { stdout: "config/secrets/\n", stderr: "" };
          }
          return {
            stdout: "config/secrets/api.key\nconfig/secrets/other.key\n",
            stderr: "",
          };
        }
        throw new Error("unexpected git call: " + args.join(" "));
      };

      await worktreeUtils.performPostCreationSetup(
        "/repo/root/.wave/worktrees/my-feat",
        "/repo/root",
      );

      expect(lsCalls).toBe(2);
      expect(git.calls[1].args).toContain("--");
      expect(git.calls[1].args).toContain("config/secrets");
      expect(vi.mocked(fs.promises.copyFile)).toHaveBeenCalledWith(
        path.join("/repo/root", "config", "secrets", "api.key"),
        path.join(
          "/repo/root/.wave/worktrees/my-feat",
          "config",
          "secrets",
          "api.key",
        ),
      );
      expect(vi.mocked(fs.promises.copyFile)).not.toHaveBeenCalledWith(
        path.join("/repo/root", "config", "secrets", "other.key"),
        expect.anything(),
      );
    });

    it("should copy nothing when no entries match", async () => {
      mockReadFile({
        [path.join("/repo/root", ".worktreeinclude")]: "dist/\n",
      });
      git.handler = (_cmd, args) => {
        if (args[0] === "ls-files") {
          return { stdout: "coverage/\nfoo.ts\n", stderr: "" };
        }
        throw new Error("unexpected git call: " + args.join(" "));
      };

      await worktreeUtils.performPostCreationSetup(
        "/repo/root/.wave/worktrees/my-feat",
        "/repo/root",
      );

      expect(vi.mocked(fs.promises.cp)).not.toHaveBeenCalled();
      expect(vi.mocked(fs.promises.copyFile)).not.toHaveBeenCalled();
    });
  });
});
