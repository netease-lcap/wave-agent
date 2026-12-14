import * as path from "node:path";
import * as fs from "node:fs";
import {
  execFileAsyncHidden,
  getDefaultRemoteBranch,
  isGitMissingError,
  getGitMainRepoRoot,
  performPostCreationSetup,
  loadMergedWaveConfig,
  // The uncommitted half of the exit criterion: one implementation of "is
  // anything uncommitted here", shared with everything else that asks.
  hasUncommittedChanges,
  hasWorktreeCreateHook,
  executeWorktreeCreateHook,
  executeWorktreeRemoveHook,
  EPHEMERAL_WORKTREE_PREFIX,
  // The worktree delete core, shared with the SDK's own removal (ExitWorktree,
  // subagent isolation, the startup sweep) so the two entry points cannot drift
  // apart again — they used to be independent implementations, one git-first.
  describeRemovalFailure,
  describeWorktreeRemovalOutcome,
  describeWorktreeResidue,
  dropWorktreeRegistration,
  finishWorktreeRemoval,
  prepareWorktreeRemoval,
  removeWorktreeContents,
  type WorktreeContentRemoval,
} from "wave-agent-sdk";
import { logger } from "./logger.js";

// Never use execFileSync here: the shared `wave --stdio` process handles all
// desktop sessions, so a synchronous git call (especially a multi-second
// recursive worktree delete or a network fetch) freezes every session.

export interface WorktreeSession {
  name: string;
  path: string;
  /**
   * The branch the worktree was CREATED on — `worktree-<name>` for a worktree
   * wave created, and what callers must record and hand back to
   * `removeWorktree`. It is not read back from the worktree: an agent may have
   * checked another branch out in there (see `removeWorktree`).
   */
  branch: string;
  repoRoot: string;
  hasUncommittedChanges: boolean;
  hasNewCommits: boolean;
  isNew: boolean;
  /**
   * True when this worktree was created by a WorktreeCreate hook (not by git).
   * Removal delegates to the WorktreeRemove hook; wave never runs
   * `git worktree remove` for hook-based worktrees (aligned with Claude Code).
   */
  hookBased?: boolean;
  /**
   * The commit the worktree's branch pointed at when THIS session took the
   * worktree over — read right after `git worktree add` for one we create, and
   * off the checkout's current HEAD for one that was already on disk.
   *
   * It is a baseline and nothing else: the exit decision asks
   * `git rev-list --count <baseCommit>..HEAD` to learn whether this session
   * added commits. It is NOT the branch tip, and it cannot be read back from
   * the worktree later — an agent may have committed in there, or checked
   * another branch out, since.
   *
   * `undefined` when git could not name one (a WorktreeCreate hook's own VCS,
   * a directory that is not a git checkout). Exit then judges uncommitted
   * changes alone instead of reading "no baseline" as "has commits".
   */
  baseCommit?: string;
}

// --- Worktree name validation ------------------------------------------------

const VALID_WORKTREE_SLUG_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const MAX_WORKTREE_SLUG_LENGTH = 64;

/** Where `createWorktree` puts worktrees, relative to the repo root. */
const WORKTREE_PARENT_SEGMENTS = [".wave", "worktrees"];

/** Branch prefix `createWorktree` gives a worktree it creates. */
const WORKTREE_BRANCH_PREFIX = "worktree-";

/**
 * Validate a worktree name before any side effects. Names are slash-separated
 * slugs: every segment must be non-empty and contain only letters, digits,
 * dots, underscores, and dashes. The total length is capped at 64 characters
 * and "." / ".." segments are rejected (path traversal protection).
 * @throws {Error} When the name is not a valid slug
 */
export function validateWorktreeSlug(name: string): void {
  if (name.length > MAX_WORKTREE_SLUG_LENGTH) {
    throw new Error(
      `Invalid worktree name: "${name}" must be ${MAX_WORKTREE_SLUG_LENGTH} characters or fewer (got ${name.length})`,
    );
  }
  // `sa-` belongs to wave's own ephemeral worktrees (subagent isolation), which
  // the startup sweep deletes once they go stale — a user's worktree must never
  // live in that namespace.
  if (name.split("/")[0].startsWith(EPHEMERAL_WORKTREE_PREFIX)) {
    throw new Error(
      `Invalid worktree name: "${name}" must not start with "${EPHEMERAL_WORKTREE_PREFIX}" (reserved for wave-managed temporary worktrees)`,
    );
  }
  for (const segment of name.split("/")) {
    if (segment === "." || segment === "..") {
      throw new Error(
        `Invalid worktree name: "${name}" must not contain "." or ".." path segments`,
      );
    }
    if (segment.length === 0 || !VALID_WORKTREE_SLUG_SEGMENT.test(segment)) {
      throw new Error(
        `Invalid worktree name: "${name}" each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`,
      );
    }
  }
}

/**
 * List all worktree paths of the git repository containing `cwd`.
 *
 * Uses `git worktree list --porcelain` (same discovery Claude Code uses for
 * its resume picker). The current worktree is returned first (when `cwd` is
 * inside one), followed by the remaining worktrees alphabetically.
 *
 * @param cwd Directory to run the git command from
 * @returns Array of absolute worktree paths; empty when git is unavailable,
 *   `cwd` is not inside a git repository, or the repo has a single worktree.
 */
export async function listWorktrees(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsyncHidden(
      "git",
      ["worktree", "list", "--porcelain"],
      // Explicit for type determinism, not a fix: `execFile` already defaults
      // `encoding` to 'utf8', so omitting it would also yield a string. Naming
      // it picks the `{ stdout: string }` overload of `execFileAsyncHidden`
      // instead of leaving the reader to know that default.
      { cwd, encoding: "utf8" },
    );

    const worktreePaths = stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).normalize("NFC"));

    if (worktreePaths.length <= 1) return worktreePaths;

    // Current worktree first, then alphabetical
    const currentWorktree = worktreePaths.find(
      (wt) => cwd === wt || cwd.startsWith(wt + path.sep),
    );
    const otherWorktrees = worktreePaths
      .filter((wt) => wt !== currentWorktree)
      .sort((a, b) => a.localeCompare(b));

    return currentWorktree
      ? [currentWorktree, ...otherWorktrees]
      : otherWorktrees;
  } catch {
    // Not a git repository, git unavailable, or command failed
    return [];
  }
}

/**
 * Create a new git worktree
 * @param name Worktree name
 * @param cwd Current working directory
 * @param options Optional creation options
 * @param options.baseRef "fresh" (default, origin/<default-branch>) | "head" (local HEAD)
 * @param options.baseBranch Explicit base branch (overrides baseRef)
 * @returns Worktree session details
 */
export async function createWorktree(
  name: string,
  cwd: string,
  options?: { baseRef?: "fresh" | "head"; baseBranch?: string },
): Promise<WorktreeSession> {
  validateWorktreeSlug(name);

  // Hook-based creation first (allows user-configured VCS, including non-git).
  // The hook prints the created worktree's absolute path to stdout; wave never
  // runs `git worktree add` when a WorktreeCreate hook is configured.
  const config = loadMergedWaveConfig(cwd);
  if (hasWorktreeCreateHook(config?.hooks)) {
    const { worktreePath } = await executeWorktreeCreateHook(
      name,
      config?.hooks,
      {
        projectDir: cwd,
        sessionId: "",
        env: config?.env,
      },
    );
    // No `baseCommit`: creation belongs to the hook, which may not be git at
    // all (or may manage the directory on its own terms), so there is no HEAD to
    // read a baseline from. Recording nothing is the honest answer — the exit
    // decision then reads uncommitted changes only, which is also what Claude
    // Code does for hook-based worktrees (it leaves `originalHeadCommit` unset
    // and never probes git through the hook's back).
    return {
      name,
      path: worktreePath,
      branch: "",
      repoRoot: getGitMainRepoRoot(cwd) ?? cwd,
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: true,
      hookBased: true,
    };
  }

  const session = await createWorktreeInternal(name, cwd, options);
  // Recorded here rather than inside `createWorktreeInternal` so every way it
  // can produce a worktree — fresh branch, branch that already existed, fetched
  // base, HEAD fallback, or a worktree that was already on disk — gets the same
  // baseline: the commit its branch points at now, i.e. where this session
  // starts from. (Claude Code records `originalHeadCommit` the same way.)
  session.baseCommit = await resolveHeadCommit(session.path);
  if (session.isNew) {
    await performPostCreationSetup(session.path, session.repoRoot);
  }
  return session;
}

/**
 * 递归 mkdir 会顺手补出上级目录：返回**这次**会新建的最高一级（本来就存在的
 * 那一级不算），全都存在则返回 null。建树失败时按它收掉，只清本次新建的东西。
 */
function topmostMissingDir(dir: string): string | null {
  let topmost: string | null = null;
  let current = path.resolve(dir);
  while (!fs.existsSync(current)) {
    topmost = current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return topmost;
}

async function createWorktreeInternal(
  name: string,
  cwd: string,
  options?: { baseRef?: "fresh" | "head"; baseBranch?: string },
): Promise<WorktreeSession> {
  const repoRoot = getGitMainRepoRoot(cwd);
  const worktreePath = path.join(repoRoot, ...WORKTREE_PARENT_SEGMENTS, name);
  const branchName = `${WORKTREE_BRANCH_PREFIX}${name}`;
  const useHead = options?.baseRef === "head";
  const resolvedBaseBranch =
    options?.baseBranch ?? (useHead ? "HEAD" : getDefaultRemoteBranch(cwd));

  // Ensure parent directory exists
  const parentDir = path.dirname(worktreePath);
  // 建 `<repo>/.wave/worktrees/` 可能是递归补出来的（`.wave/` 也不在）。
  // 下面建树失败时要把这次新建的这几级一并收掉：`getGitMainRepoRoot` 在非 git
  // 目录上会退回 cwd，于是「不是仓库」的一次尝试会在用户目录里留下一棵空树，
  // 之后再打开这个目录还看得见 `.wave/worktrees/`。
  const createdParent = topmostMissingDir(parentDir);
  if (createdParent) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  /** 建不出来就把这次顺手建出来的目录收掉，再把错误原样抛回去。 */
  const failWithCreatedDirs = (error: Error): Error => {
    if (!createdParent) return error;
    try {
      fs.rmSync(createdParent, { recursive: true, force: true });
    } catch {
      // 删不掉（权限 / 被占用）不该盖住真正的失败原因。
    }
    return error;
  };

  // Check if worktree already exists
  if (fs.existsSync(worktreePath)) {
    // If it exists, we assume it's already set up correctly
    return {
      name,
      path: worktreePath,
      branch: branchName,
      repoRoot,
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: false,
    };
  }

  try {
    // Create worktree and branch
    await execFileAsyncHidden(
      "git",
      ["worktree", "add", "-b", branchName, worktreePath, resolvedBaseBranch],
      {
        cwd: repoRoot,
      },
    );

    return {
      name,
      path: worktreePath,
      branch: branchName,
      repoRoot,
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: true,
    };
  } catch (error: unknown) {
    // Missing git is an environment problem, not a worktree problem: the shared
    // sentence already carries the install step and "restart the app", so keep
    // it unwrapped instead of burying it under "Failed to create worktree"
    // (spec multi-agent/worktree.md 场景 1).
    if (isGitMissingError(error)) throw error;
    const stderr =
      (error as { stderr?: Buffer | string }).stderr?.toString() || "";
    if (stderr.includes("already exists")) {
      // If branch already exists, try to add worktree without -b
      try {
        await execFileAsyncHidden(
          "git",
          ["worktree", "add", worktreePath, branchName],
          {
            cwd: repoRoot,
          },
        );
        return {
          name,
          path: worktreePath,
          branch: branchName,
          repoRoot,
          hasUncommittedChanges: false,
          hasNewCommits: false,
          isNew: true,
        };
      } catch (innerError: unknown) {
        throw failWithCreatedDirs(
          new Error(
            `Failed to add existing worktree branch: ${(innerError as Error).message}`,
          ),
        );
      }
    }
    if (
      !useHead &&
      (stderr.includes("not a valid object name") ||
        stderr.includes("unknown revision"))
    ) {
      // Base branch not fetched yet — try fetching then retrying
      const branchNameOnly = resolvedBaseBranch.split("/").pop()!;
      try {
        await execFileAsyncHidden("git", ["fetch", "origin", branchNameOnly], {
          cwd: repoRoot,
        });
        await execFileAsyncHidden(
          "git",
          [
            "worktree",
            "add",
            "-b",
            branchName,
            worktreePath,
            resolvedBaseBranch,
          ],
          {
            cwd: repoRoot,
          },
        );
        return {
          name,
          path: worktreePath,
          branch: branchName,
          repoRoot,
          hasUncommittedChanges: false,
          hasNewCommits: false,
          isNew: true,
        };
      } catch {
        // Fetch or retry failed — fall back to HEAD
        try {
          await execFileAsyncHidden(
            "git",
            ["worktree", "add", "-b", branchName, worktreePath, "HEAD"],
            {
              cwd: repoRoot,
            },
          );
          return {
            name,
            path: worktreePath,
            branch: branchName,
            repoRoot,
            hasUncommittedChanges: false,
            hasNewCommits: false,
            isNew: true,
          };
        } catch {
          throw failWithCreatedDirs(
            new Error(
              `Failed to create worktree: ${(error as Error).message}\n${stderr}`,
            ),
          );
        }
      }
    }
    throw failWithCreatedDirs(
      new Error(
        `Failed to create worktree: ${(error as Error).message}\n${stderr}`,
      ),
    );
  }
}

/** First line of a captured stderr/message, trimmed and length-capped. */
function firstLine(text: string | undefined, max = 200): string {
  if (!text) return "";
  const line = text.trim().split("\n")[0].trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * Summarise why a git command failed. execFile rejections carry the exit code
 * and the child's stderr; without them a failure is indistinguishable from a
 * missing git, a locked index, or a plain git error.
 *
 * Only `git worktree prune` can fail here now — git no longer performs the
 * delete itself (see `removeWorktree`), so there is no `worktree remove`
 * stderr left to explain.
 */
function describeGitFailure(error: unknown): string {
  const e = error as {
    code?: number | string;
    signal?: string;
    stderr?: string;
    message?: string;
  };
  const parts: string[] = [];
  if (e.code !== undefined) parts.push(`code=${e.code}`);
  if (e.signal) parts.push(`signal=${e.signal}`);
  const stderr = firstLine(e.stderr);
  if (stderr) parts.push(`stderr=${stderr}`);
  if (parts.length === 0) parts.push(`message=${firstLine(e.message)}`);
  return parts.join(" ");
}

/**
 * Waits between content-delete attempts on the worktree directory. Mutable so
 * tests can zero them out.
 *
 * The first attempt still runs immediately; these only spread the retries.
 * Windows keeps a directory alive for as long as any process holds it as its
 * cwd (a killed shell, `node --watch`, a test runner), and that handle is
 * released asynchronously — the caller's teardown may well have returned before
 * the OS let go (issue #2763: the same `rm -rf` succeeds a few seconds later by
 * hand). Three attempts over ~0.9s covers the release lag without turning a
 * genuinely locked directory into a multi-second stall.
 *
 * These cover the content delete only. Once the `.git` pointer is gone there is
 * nothing left worth retrying — an empty directory's removal either works at
 * once or is blocked by something a wait will not fix — and a retry there would
 * reopen exactly the window this ordering exists to close.
 */
export const worktreeRemoveRetry = { delaysMs: [300, 600] };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface WorktreeContentAttempts {
  error: unknown | null;
  deleted: number;
  /** Passes that ran. More than one means the first ones hit something transient. */
  attempts: number;
  /** The whole step, retries and their sleeps included. */
  elapsedMs: number;
  /**
   * The last pass's own facts. `deleted` above is the high-water mark across
   * every pass; these two describe the pass that actually answered.
   */
  entries: number;
  failedEntry: WorktreeContentRemoval["failedEntry"];
}

/**
 * The shared `removeWorktreeContents` with the short retry above. Returns null
 * once every entry except `.git` is gone, the last error otherwise. Existence is
 * deliberately not probed here: the caller already decides "did it actually go"
 * from the filesystem, and an extra stat per attempt would only make that harder
 * to reason about.
 *
 * The retry lives here rather than in the shared core because how long to wait
 * for a just-exited process is this entry point's call — the SDK's caller
 * deletes once. It wraps this one call and no other: the `.git` unlink and the
 * shell delete happen after it, and retrying them makes no sense once the
 * pointer is gone.
 */
async function rmWorktreeContentsWithRetries(
  worktreePath: string,
): Promise<WorktreeContentAttempts> {
  const startedAt = Date.now();
  let attempt = await removeWorktreeContents(worktreePath);
  // Keep the high-water mark: a retry re-reads the directory, so its count can
  // only be read as "how much of this pass deleted something".
  let deleted = attempt.deleted;
  let attempts = 1;
  for (const delayMs of worktreeRemoveRetry.delaysMs) {
    if (!attempt.error) break;
    // One line per failed pass, and the only record of whether the failure was
    // transient: an entry that clears on the next attempt was held by something
    // that was still exiting, one that outlasts every delay was held by
    // something else. `failedEntry` is the fact the errno cannot give.
    const errno = (attempt.error as NodeJS.ErrnoException | undefined)?.code;
    logger.warn(
      `Worktree content delete attempt failed: path=${worktreePath} ` +
        `attempt=${attempts} nextDelayMs=${delayMs}` +
        (typeof errno === "string" ? ` code=${errno}` : "") +
        ` failedEntry=${attempt.failedEntry?.name ?? "unknown"}` +
        ` failedEntryKind=${attempt.failedEntry?.kind ?? "unknown"}` +
        ` deleted=${attempt.deleted}/${attempt.entries}`,
    );
    await sleep(delayMs);
    attempt = await removeWorktreeContents(worktreePath);
    deleted = Math.max(deleted, attempt.deleted);
    attempts++;
  }
  return {
    error: attempt.error,
    deleted,
    attempts,
    elapsedMs: Date.now() - startedAt,
    entries: attempt.entries,
    failedEntry: attempt.failedEntry,
  };
}

export interface WorktreeChanges {
  /** Uncommitted (tracked-modified or untracked) files in the worktree. */
  files: number;
  /** Commits on the checked-out branch that the base branch does not have. */
  commits: number;
}

/**
 * The linked worktree a directory sits in, derived from the filesystem only.
 * Same field semantics as `createWorktree`'s result, so a caller can hand it
 * straight to `removeWorktree` — except for `branch`, which is read off the
 * worktree's HEAD and is therefore **the branch it has checked out now**, not
 * the branch it was created on. Removal must pass the creation branch (the
 * session's snapshot, or `worktreeCreationBranch`); see `removeWorktree`.
 */
export interface DerivedWorktree {
  path: string;
  /**
   * The branch checked out in the worktree right now (`<gitdir>/HEAD`), or `""`
   * for a detached HEAD. Informational: never use it as "the worktree's branch"
   * for deletion — an agent may have checked a branch of the user's out in
   * there.
   */
  branch: string;
  repoRoot: string;
  hookBased: boolean;
}

/**
 * Work out whether `sessionDir` **is** a linked git worktree — and which one —
 * without running git.
 *
 * Two callers need this and both need it cheap: `listDaemonSessions` embeds the
 * answer in every session row (the remote page decides from it whether deleting
 * a session also deletes a worktree), and `destroy --removeWorktree` needs the
 * path/branch/repoRoot that `removeWorktree` takes. Shelling out per row is not
 * an option — `listDaemonSessions` runs on every reconnect, snapshot and page
 * open, and a synchronous git call in this process freezes every session it
 * serves (see the note at the top of this file). So the whole derivation is
 * plain fs reads:
 *
 * - `.git` a **directory** in `sessionDir` ⇒ it is the main working tree, not a
 *   worktree ⇒ `undefined` (removing it would be removing the repository).
 * - `.git` a **file** ⇒ a linked worktree; the file holds `gitdir: <path>`,
 *   which is where that worktree's own HEAD lives.
 * - branch = `<gitdir>/HEAD` (`ref: refs/heads/<name>`); a detached HEAD has no
 *   branch, which returns `""` — the same thing `git branch --show-current`
 *   says, and `removeWorktree` skips a branch it cannot name.
 * - repoRoot = the main repository root, i.e. the directory *above* the common
 *   git dir that `<gitdir>/commondir` points at (`<repoRoot>/.git`).
 *
 * `sessionDir` must be the worktree root itself (the directory a session was
 * created in) — a subdirectory of a worktree has no `.git` of its own, and this
 * returns `undefined` for it rather than guessing. Every failure path returns
 * `undefined`: "not a worktree / cannot tell" is a legitimate answer and must
 * never throw into a caller that is only decorating a list.
 */
export function deriveWorktreeInfo(
  sessionDir: string,
): DerivedWorktree | undefined {
  try {
    if (!sessionDir) return undefined;
    const dir = path.resolve(sessionDir);
    const gitEntry = path.join(dir, ".git");
    if (!fs.statSync(gitEntry).isFile()) return undefined;

    const prefix = "gitdir: ";
    const content = fs.readFileSync(gitEntry, "utf8").trim();
    if (!content.startsWith(prefix)) return undefined;
    const gitDir = path.resolve(dir, content.substring(prefix.length).trim());

    let branch = "";
    try {
      const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
      const refPrefix = "ref: refs/heads/";
      if (head.startsWith(refPrefix)) {
        branch = head.substring(refPrefix.length);
      }
    } catch {
      // Detached/unreadable HEAD: no branch to delete, the worktree is still
      // identifiable.
    }

    let repoRoot = "";
    try {
      const common = fs
        .readFileSync(path.join(gitDir, "commondir"), "utf8")
        .trim();
      const commonDir = path.resolve(gitDir, common);
      repoRoot =
        path.basename(commonDir) === ".git"
          ? path.dirname(commonDir)
          : commonDir;
    } catch {
      return undefined;
    }
    if (!repoRoot) return undefined;

    // Hook-based worktrees are removed by the WorktreeRemove hook, never by
    // `git worktree remove` — mirror createWorktree's own hookBased decision
    // (same test `wave daemon destroy --remove-worktree` uses).
    const config = loadMergedWaveConfig(repoRoot);
    return {
      path: dir,
      branch,
      repoRoot,
      hookBased: hasWorktreeCreateHook(config?.hooks),
    };
  } catch {
    return undefined;
  }
}

/**
 * The branch `createWorktree` created for a worktree, recovered from where that
 * worktree sits: `<repoRoot>/.wave/worktrees/<name>` is on
 * `worktree-<name>` (see `createWorktreeInternal`).
 *
 * This exists because git keeps no record of it. `git worktree list
 * --porcelain` and `<gitdir>/HEAD` both report the branch a worktree has
 * checked out *at the moment you ask*, so once an agent runs `git checkout
 * <something-else>` inside the worktree they name that branch instead — the
 * branch the user owns, possibly holding commits reachable from nowhere else.
 * A removal must delete the branch wave created, and the path is the only
 * surviving record of it besides a caller's own snapshot.
 *
 * The name is taken from the **tail** of `path` — every segment below
 * `.wave/worktrees` — and the parent directory is never string-compared
 * against `repoRoot`. The two paths reach us from different sources: `path` is
 * whatever the OS or host handed over (`fs.mkdtempSync`, a session's cwd, a
 * transcript header), while `repoRoot` is the path **git** canonicalized and
 * wrote into `<gitdir>/commondir`. On Windows the same directory routinely
 * arrives in two forms — 8.3 short name (`C:\Users\RUNNER~1\…`), unexpanded
 * symlink/junction, drive-letter case — and Windows compares paths
 * case-insensitively while a string compare does not, so the old
 * `path.startsWith(parentDir)` called a legitimate worktree "not wave's" and
 * the creation branch was never deleted. That is what turned `check-windows`
 * red on main after #2721. Whether the path really sits in *this* repo's
 * directory is not decidable from the strings anyway; `removeWorktree` asks git
 * whether the branch it is about to delete exists there instead.
 *
 * Returns `undefined` for a path that is not laid out under a
 * `.wave/worktrees` directory (a hand-made `git worktree add`, a hook-managed
 * one): its branch is not wave's to name — and for an unknown `repoRoot`,
 * because a caller that cannot resolve the repository has nothing to look a
 * branch up in.
 */
export function worktreeCreationBranch(
  worktree: Pick<DerivedWorktree, "path" | "repoRoot">,
): string | undefined {
  if (!worktree.repoRoot || !worktree.path) return undefined;
  const segments = path.resolve(worktree.path).split(path.sep).filter(Boolean);
  // Deepest `.wave/worktrees` pair first: a repository checked out *inside*
  // another wave worktree still names the innermost worktree.
  for (let i = segments.length - 2; i >= 0; i--) {
    if (
      segments[i] !== WORKTREE_PARENT_SEGMENTS[0] ||
      segments[i + 1] !== WORKTREE_PARENT_SEGMENTS[1]
    ) {
      continue;
    }
    // Names are slug paths (see validateWorktreeSlug), so the branch keeps the
    // slashes; a path that ends at `worktrees` itself names nothing.
    const name = segments.slice(i + 2).join("/");
    return name ? `${WORKTREE_BRANCH_PREFIX}${name}` : undefined;
  }
  return undefined;
}

/**
 * Count what deleting a worktree would throw away, so the caller can warn
 * before it happens. Both counts are best-effort: an unknown base branch (never
 * fetched, branch rewritten) only zeroes the commit count, and a worktree that
 * is gone or not a git repository reports `null` instead of a misleading 0.
 *
 * @param worktreePath Worktree directory to inspect
 * @param baseBranch Branch the worktree was created from (defaults to the
 *   repository's default remote branch)
 */
export async function getWorktreeChanges(
  worktreePath: string,
  baseBranch?: string,
): Promise<WorktreeChanges | null> {
  let files: number;
  try {
    const { stdout } = await execFileAsyncHidden(
      "git",
      ["status", "--porcelain"],
      {
        cwd: worktreePath,
        encoding: "utf8",
      },
    );
    files = stdout.split("\n").filter((line) => line.trim().length > 0).length;
  } catch {
    return null;
  }

  let commits = 0;
  try {
    const base = baseBranch ?? getDefaultRemoteBranch(worktreePath);
    const { stdout } = await execFileAsyncHidden(
      "git",
      ["rev-list", "--count", `${base}..HEAD`],
      { cwd: worktreePath, encoding: "utf8" },
    );
    commits = Number.parseInt(stdout.trim(), 10) || 0;
  } catch {
    // Unknown base (e.g. the branch was never fetched): the commit count is
    // unknowable, but the uncommitted files below are still real.
  }

  return { files, commits };
}

/**
 * The commit `cwd`'s HEAD points at right now, or `undefined` when git cannot
 * name one (not a git checkout, git missing, a repository with no commit yet).
 * Best-effort by design: a missing baseline only narrows what the exit can
 * judge, it must never fail worktree creation.
 */
async function resolveHeadCommit(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsyncHidden("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
    });
    const commit = stdout.trim();
    return commit.length > 0 ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** The two facts an exit decides on: did this session leave anything behind? */
export interface WorktreeSessionChanges {
  /** The worktree has files that were changed or added and never committed. */
  hasUncommittedChanges: boolean;
  /** This session committed at least once since it took the worktree over. */
  hasNewCommits: boolean;
}

/**
 * What this session put into its worktree — the one criterion every exit path
 * judges (the TUI's exit prompt and both `-p` exits), so the three cannot drift
 * apart.
 *
 * The commit half asks "how far has HEAD moved since this session took the
 * worktree over?" (`git rev-list --count <baseCommit>..HEAD`), which is what
 * Claude Code's `WorktreeExitDialog` asks. It deliberately does NOT ask how far
 * the branch is from the repository's default branch: that question is true for
 * a worktree cut from a feature branch the moment it opens, stays true forever
 * once the branch has been squash-merged upstream, and is true whenever
 * `origin/main` is behind — so a clean worktree this session never touched gets
 * told it has commits to lose, and the default answer (keep) leaves it behind.
 *
 * With no `baseCommit` (hook-based worktrees, a creation whose HEAD could not be
 * read) there is nothing to count from, so commits are not judged at all and
 * the uncommitted half decides alone — never "assume it has commits".
 */
export async function assessWorktreeSessionChanges(
  session: WorktreeSession,
): Promise<WorktreeSessionChanges> {
  return {
    hasUncommittedChanges: hasUncommittedChanges(session.path),
    hasNewCommits: await hasCommitsSince(session.path, session.baseCommit),
  };
}

/**
 * Did HEAD in `cwd` move past `baseCommit`? The exit only asks *whether* there
 * is anything to lose, so one commit and fifty read the same.
 *
 * An unknown baseline, or a git that cannot answer (base commit gone, index
 * locked, directory no longer a checkout), reads as "no commits": claiming
 * commits we cannot count is exactly the false alarm that leaves empty
 * worktrees behind on every exit. The uncommitted half is still reported
 * separately, so a dirty worktree is never missed.
 */
async function hasCommitsSince(
  cwd: string,
  baseCommit: string | undefined,
): Promise<boolean> {
  if (!baseCommit) return false;
  try {
    const { stdout } = await execFileAsyncHidden(
      "git",
      ["rev-list", "--count", `${baseCommit}..HEAD`],
      { cwd, encoding: "utf8" },
    );
    return (Number.parseInt(stdout.trim(), 10) || 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Remove a git worktree and the branch it was created on.
 * @param session Worktree session details. `branch` must be the branch the
 *   worktree was CREATED on (a snapshot the caller recorded at creation time,
 *   or `worktreeCreationBranch`) — never the branch that directory happens to
 *   have checked out, which an in-session `git checkout` can change.
 *
 * The order is inverted relative to "let git delete it" — git performs no part
 * of the delete at all — but the `.git` pointer is deliberately *not* first:
 *
 *   1. the checks git used to make (main working tree / lock / points back);
 *   2. read the pointer's bytes;
 *   3. Windows only: clear the reparse points;
 *   4. delete every entry under the worktree except the root `.git`  ← retried;
 *   5. unlink the root `.git`;
 *   6. remove the now-empty directory;
 *   7. only if 6 failed: write the pointer back;
 *   8. `git worktree prune`, then `git branch -D`.
 *
 * git's exit code is not trustworthy for this job. `git worktree remove`
 * deletes the metadata before the working directory, and on Windows it cannot
 * recurse over the junctions pnpm's node_modules is made of — it deletes the
 * files, leaves the skeleton behind and still exits 0; the opposite also
 * happens (it deregisters, then fails to delete). Either way the directory and
 * git's records end up disagreeing, which is the "residue + branch still there
 * + worktree no longer registered" report. So git no longer deletes: the
 * contents go first with the pointer still in place (the long, failure-prone
 * step), then the pointer is unlinked, then the empty shell is removed with a
 * recursive `fs.promises.rm` on an extended-length path (bypasses MAX_PATH), and
 * `prune` ties up the registration afterwards.
 *
 * Steps 4 and 5 are in that order because step 4 is the one that takes seconds
 * and the one that fails on a held file. While it runs git still registers the
 * worktree, so a process killed there leaves something `git worktree prune` and
 * the next removal both find. A failure after the content pass has deleted
 * anything drops that registration instead of restoring the pointer: the
 * directory is not a checkout any more, and leaving git listing it forever is
 * the residue issue #3280 is about (Claude Code's `deregisterIfStopped`).
 *
 * The checks git used to make — is this the main working tree, is it
 * `git worktree lock`ed, does its `.git` really point into this repo — plus the
 * pointer handling and the delete come from the shared core
 * (`worktreeRemoval.ts`, exported by `wave-agent-sdk`), which is also what the
 * SDK's own removal uses (ExitWorktree, subagent isolation, the startup sweep).
 * One delete core, two calling conventions; they used to be independent
 * implementations and drifted. What stays here is this package's half: git
 * calls are async (a synchronous spawn would freeze every session the shared
 * `wave --stdio` process serves), so is every filesystem step of the delete
 * (same reason — this process serves several sessions, and the remote-control
 * `destroy` reply rides on the event loop), the *content* delete retries
 * (`worktreeRemoveRetry`) because Windows releases a just-exited process's
 * directory handle asynchronously, and the answer is "is the directory gone"
 * rather than nothing.
 *
 * Returns whether the directory is actually gone (not whether the removal was
 * attempted) — a caller that reports the outcome to a user must print it rather
 * than assume success, because every failure mode above is silent by design.
 * A refusal (locked, `.git` not pointing into this repo, main working tree) is
 * the same answer as a failed delete: `false`, with the directory and its
 * branch untouched.
 *
 * The branch is deleted only when `repoRoot` actually has it (`branchExists`),
 * so a name inferred from the path — which no longer depends on how the two
 * path strings are spelled, see `worktreeCreationBranch` — can never delete
 * something else.
 */
export async function removeWorktree(
  session: WorktreeSession,
): Promise<boolean> {
  // Hook-based worktrees are removed by the WorktreeRemove hook; wave never
  // runs `git worktree remove` for them. If no WorktreeRemove hook is
  // configured, the worktree is left in place with a warning (CC semantics).
  if (session.hookBased) {
    const config = loadMergedWaveConfig(session.repoRoot);
    const hookRan = await executeWorktreeRemoveHook(
      session.path,
      config?.hooks,
      {
        projectDir: session.repoRoot,
        sessionId: "",
        env: config?.env,
      },
    );
    if (!hookRan) {
      logger.warn(
        `No WorktreeRemove hook configured, hook-based worktree left at: ${session.path}`,
      );
    }
    // The hook decides what it deletes (it may be a VCS wave knows nothing
    // about), so the filesystem is the only honest answer.
    return !fs.existsSync(session.path);
  }

  const repoRoot = session.repoRoot;
  const worktreePath = session.path;

  // Steps 1–3 — the checks git used to make, the Windows reparse-point pass and
  // the pointer read — all in the shared core, so this path and the SDK's cannot
  // diverge.
  const prepared = await prepareWorktreeRemoval({ worktreePath, repoRoot });

  if (prepared.status === "refused") {
    // Nothing was deleted and the directory is still there, so this is a
    // `false` answer to "is the directory gone" — not a throw.
    logger.warn(
      `Removal refused: path=${worktreePath} refusal=${prepared.reason} — ${prepared.message}`,
    );
    return false;
  }

  if (prepared.status === "prepared") {
    if (prepared.leftover) {
      // No pointer: a previous cleanup already took it, so git does not know
      // this directory any more — it is just files.
      logger.warn(
        `Worktree .git pointer already gone — deleting the directory as a ` +
          `plain leftover: path=${worktreePath}`,
      );
    }
    if (prepared.reparsePointsUnlinked > 0) {
      logger.info(
        `Unlinked ${prepared.reparsePointsUnlinked} reparse point(s) before ` +
          `removing the worktree: path=${worktreePath}`,
      );
    }

    // Step 4, retried — the only retried step, and the only one that runs while
    // git still registers the worktree. Whether that registration survives is
    // decided by one fact: did the pass delete anything? An untouched checkout is
    // still a worktree and stays registered; a half-deleted one is not, and git
    // listing it forever is the residue issue #3280 is about.
    const contents = await rmWorktreeContentsWithRetries(worktreePath);
    if (contents.error) {
      const errno = (contents.error as NodeJS.ErrnoException | undefined)?.code;
      const registration =
        contents.deleted > 0
          ? await dropWorktreeRegistration({
              worktreePath,
              repoRoot,
              pointer: prepared.pointer,
            })
          : null;
      if (registration?.dropped) {
        await pruneWorktreeRegistration(repoRoot, worktreePath);
      }
      logger.error(
        (registration === null
          ? `Failed to remove the worktree's contents — nothing was deleted, ` +
            `so git still registers it: `
          : registration.dropped
            ? `Failed to remove the worktree's contents — it is not a checkout ` +
              `any more, so its git registration was dropped: `
            : `Failed to remove the worktree's contents — it is not a checkout ` +
              `any more, but its git registration could not be dropped: `) +
          `path=${worktreePath} stage=contents` +
          (typeof errno === "string" ? ` code=${errno}` : "") +
          ` attempts=${contents.attempts} elapsedMs=${contents.elapsedMs}` +
          ` failedEntry=${contents.failedEntry?.name ?? "unknown"}` +
          ` failedEntryKind=${contents.failedEntry?.kind ?? "unknown"}` +
          ` deleted=${contents.deleted}/${contents.entries}` +
          ` ${describeRemovalFailure(contents.error, prepared.reparsePointUnremovable)} ` +
          (registration === null
            ? "registrationDropped=false"
            : `registrationDropped=${registration.dropped}` +
              (registration.dropped
                ? ""
                : ` registrationKeptBecause=${firstLine(registration.reason)}`)) +
          ` residue=${describeWorktreeResidue(worktreePath)}`,
        contents.error,
      );
    } else {
      // The retry timeline's happy ending: `attempts` is 1 on the ordinary path
      // and only says something when it is not.
      logger.info(
        `Deleted the worktree's contents: path=${worktreePath} ` +
          `attempts=${contents.attempts} elapsedMs=${contents.elapsedMs} ` +
          `entries=${contents.entries}`,
      );

      // Steps 5–7: unlink the pointer, remove the shell, and — if either fails —
      // drop git's registration of a directory that has no contents left to
      // check out. That decision may only be taken here, after the retries
      // above: an attempt sandwiched between them could drop a worktree a later
      // attempt then deletes successfully.
      const finish = await finishWorktreeRemoval({
        worktreePath,
        repoRoot,
        pointer: prepared.pointer,
        reparsePointUnremovable: prepared.reparsePointUnremovable,
      });

      if (finish.status !== "removed" && finish.registration.dropped) {
        await pruneWorktreeRegistration(repoRoot, worktreePath);
      }

      if (finish.status === "pointer-stuck") {
        // The contents are already gone, so the registration was dropped: the
        // surviving directory is plain files, and the shared tail below reports
        // it and returns false.
        logger.error(
          `Failed to remove worktree or branch: path=${worktreePath} ` +
            `stage=unlink(.git) ${finish.reason} ` +
            `registrationDropped=${finish.registration.dropped}` +
            (finish.registration.dropped
              ? ""
              : ` registrationKeptBecause=${firstLine(finish.registration.reason)}`) +
            ` residue=${describeWorktreeResidue(worktreePath)}`,
        );
      } else if (finish.status === "shell-stuck") {
        // The raw errno next to the translated sentence: the sentence says what
        // to do about it, the code is what a bug report or a search matches.
        const errno = (finish.error as NodeJS.ErrnoException | undefined)?.code;
        logger.error(
          `Failed to remove worktree directory: path=${worktreePath} stage=fs` +
            (typeof errno === "string" ? ` code=${errno}` : "") +
            ` ${finish.reason} ` +
            `registrationDropped=${finish.registration.dropped}` +
            (finish.registration.dropped
              ? ""
              : ` registrationKeptBecause=${firstLine(finish.registration.reason)}`) +
            ` residue=${describeWorktreeResidue(worktreePath)}`,
          finish.error,
        );
      }
    }
  }

  // The directory, not any exit code, decides whether the removal happened. A
  // surviving directory means its checkout (and any uncommitted work in it) is
  // still on disk, and the branch is the only ref still leading back to it.
  if (fs.existsSync(worktreePath)) {
    logger.warn(
      `Worktree directory survived removal — keeping ` +
        `${session.branch || "its branches"} so any work left in it is still ` +
        `reachable by name: path=${worktreePath} residue=${describeWorktreeResidue(worktreePath)}`,
    );
    return false;
  }

  // git's registration deliberately outlives the directory while the contents
  // are being deleted, so this is the step that drops it, and it has to run
  // before `branch -D`, which git refuses for a branch a registered worktree
  // still has checked out. It runs only once the directory is really gone:
  // pruning while the worktree is still on disk would deregister a directory a
  // refusal deliberately left registered (and would not remove the entry
  // anyway, since git only prunes registrations whose worktree is missing).
  await pruneWorktreeRegistration(repoRoot, worktreePath);

  // Delete the worktree's own branch. Branches the user checked out inside the
  // worktree are never touched — they may hold commits that are not reachable
  // from anywhere else (aligned with Claude Code). That is why `session.branch`
  // has to be the creation-time branch: reading it back from the worktree (its
  // HEAD) would name whatever was checked out last, i.e. exactly the branch
  // that must survive. An unknown branch deletes nothing at all.
  if (!session.branch) {
    logger.warn(
      `No branch recorded for the worktree at ${worktreePath} — keeping every ` +
        `branch rather than deleting the one it had checked out`,
    );
    return true;
  }
  // A name derived from the worktree's path layout (rather than snapshotted at
  // creation) is only a candidate: the layout says what name wave *would* have
  // used, not that this repository has that branch. Ask git before deleting —
  // a name that does not resolve here means the guess was wrong or the branch
  // is already gone, and either way the safe outcome is to delete nothing.
  if (!(await branchExists(repoRoot, session.branch))) {
    logger.warn(
      `No branch ${session.branch} in ${repoRoot} — keeping every branch ` +
        `(the worktree at ${worktreePath} was not created on it, or it is ` +
        `already gone)`,
    );
    return true;
  }
  try {
    await execFileAsyncHidden("git", ["branch", "-D", session.branch], {
      cwd: repoRoot,
    });
  } catch {
    // Ignore errors deleting original branch
  }
  return true;
}

/**
 * Drop git's record of a worktree that is no longer on disk.
 *
 * `git worktree prune` removes administrative dirs whose worktree has
 * disappeared — exactly the state this removal leaves behind on purpose (see
 * `removeWorktree`). A failure only warns: the directory is already gone by
 * then, so all that is left is a stale entry a later `prune` will drop.
 */
async function pruneWorktreeRegistration(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  try {
    await execFileAsyncHidden("git", ["worktree", "prune"], {
      cwd: repoRoot,
    });
  } catch (error) {
    logger.warn(
      `git worktree prune failed after removing a worktree: ` +
        `path=${worktreePath} ${describeGitFailure(error)}`,
      error,
    );
  }
}

/**
 * What to tell the user when `removeWorktree` returned `false`.
 *
 * The text itself lives in the shared core
 * (`describeWorktreeRemovalOutcome`), because `false` does not only mean "the
 * delete failed": the removal is also refused outright for a `git worktree
 * lock`ed worktree, a directory that is its own repository, and the main
 * working tree. Only the first case should be answered with `rm -rf`, and this
 * signature has no room for the reason — the core therefore probes the
 * directory instead. Keeping the wrapper means the four callers (TUI exit,
 * `-p` twice, `wave daemon destroy --remove-worktree`) do not change.
 */
export function describeWorktreeSurvival(worktree: {
  path: string;
  branch: string;
  repoRoot: string;
}): string {
  return describeWorktreeRemovalOutcome({
    worktreePath: worktree.path,
    repoRoot: worktree.repoRoot,
    branch: worktree.branch,
  });
}

/**
 * Does `repoRoot` have a local branch called exactly `branch`?
 *
 * `git branch --list` takes a glob pattern, so the listing is compared back
 * against the exact name instead of trusting "it printed something". Any git
 * failure counts as "no such branch" — the caller then keeps every branch.
 */
async function branchExists(
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsyncHidden(
      "git",
      ["branch", "--list", "--format=%(refname:short)", branch],
      { cwd: repoRoot, encoding: "utf8" },
    );
    return stdout.trim() === branch;
  } catch {
    return false;
  }
}
