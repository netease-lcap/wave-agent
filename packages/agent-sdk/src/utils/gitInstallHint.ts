/**
 * The one sentence used when the `git` executable itself could not be started —
 * spec `multi-agent/worktree.md`「git 未安装时给出可执行的提示」and
 * `ecosystem/plugin.md`「git 不可用时说清市场为什么用不了」.
 *
 * Why normalise the failure instead of probing git up front: "git is missing"
 * arrives as the same process-level failure (`spawn git ENOENT`) no matter who
 * started it — `-w`, `EnterWorktree`, `ExitWorktree`, a subagent worktree, a
 * marketplace clone, the branch list behind the desktop new-session page. A
 * pre-check per call site forks an extra process on every one of them and still
 * misses whichever path someone forgot; rewriting the failure once, in
 * `utils/execFileHidden.ts` (the layer every git child process already goes
 * through), covers them all. Claude Code does the same thing in its spawn
 * wrapper.
 *
 * The install step is per platform because that is the part users get stuck on
 * — "install git" alone sends them to a search engine. Nothing is polled and
 * nothing is retried: install git, restart the app, try again (spec 场景 5).
 */
import { existsSync } from "node:fs";

/**
 * What a POSIX shell answers for "command not found", and what Claude Code uses
 * for its own missing-binary failures. An outer layer that only looks at `code`
 * therefore still reads it as "the command never ran", not "git said no".
 */
export const GIT_MISSING_CODE = 127;

/** Install steps for the platform the user is sitting on. */
export function gitInstallHint(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return "Install Git from https://git-scm.com/download/win, then restart the app.";
  }
  if (platform === "darwin") {
    return "Install Git by running `xcode-select --install`, then restart the app.";
  }
  return "Install Git with your system's package manager, then restart the app.";
}

/** "What is missing + how to install it + restart", in one line. */
export function gitMissingMessage(
  platform: NodeJS.Platform = process.platform,
): string {
  return `Git is required but was not found. ${gitInstallHint(platform)}`;
}

/** Shape of a `git` failure after normalisation (see `normalizeGitSpawnFailure`). */
export interface GitMissingError extends Error {
  code: number;
  gitMissing: true;
}

export function createGitMissingError(
  platform: NodeJS.Platform = process.platform,
): GitMissingError {
  const error = new Error(gitMissingMessage(platform)) as GitMissingError;
  error.code = GIT_MISSING_CODE;
  error.gitMissing = true;
  return error;
}

/**
 * Did this failure come from "git is not installed"? The only reader of the
 * marker `normalizeGitSpawnFailure` / `createGitMissingError` put on the error
 * — call sites branch on this instead of matching on the sentence, so the
 * wording stays free to change.
 */
export function isGitMissingError(error: unknown): boolean {
  return (
    (error as { gitMissing?: boolean } | null | undefined)?.gitMissing === true
  );
}

/** Node's "the executable is not there" code (as opposed to git running and
 *  exiting non-zero).
 *
 *  `EACCES` is deliberately NOT included: it means the command *is* there but
 *  could not be started (no execute bit, a locked binary, an unlistable cwd), so
 *  answering "Git is required but was not found — install it" would send the
 *  user to reinstall something they already have. Those keep git's own error. */
function isSpawnFailure(error: object): boolean {
  return (error as { code?: unknown }).code === "ENOENT";
}

/**
 * Rewrite "the git executable never started" into `gitMissingMessage()`, and
 * leave every other failure exactly as it was.
 *
 * Two things must survive, which is why the original error object is mutated
 * rather than replaced:
 * - `error.stderr` — `GitService.handleGitError` classifies real git failures
 *   from it (repository not found / auth / rate limit / not a repo). A fresh
 *   error object would silently degrade all of those to "Git operation failed".
 * - `error.syscall` / `spawnargs` — anything still printing the raw failure for
 *   diagnostics keeps working.
 *
 * It only rewrites when all of these hold:
 * - the command is literally `git` (a path such as `/usr/bin/git` is a call
 *   site's own decision — those report in their own words);
 * - node reported a spawn failure rather than git exiting non-zero;
 * - stderr is empty (a started-but-failed git always writes something);
 * - the caller's `cwd` still exists — node answers ENOENT for a missing *cwd*
 *   too, and calling that "git is not installed" would be a lie that also
 *   breaks the deleted-workdir recovery path (spec multi-agent/worktree.md
 *   「手动删除 worktree 后会话自动恢复」, which tells the two apart).
 */
export function normalizeGitSpawnFailure(
  command: string,
  options: { cwd?: string | URL } | undefined,
  error: unknown,
): unknown {
  if (!error || typeof error !== "object") return error;
  if (command !== "git") return error;
  if (!isSpawnFailure(error)) return error;
  const stderr = (error as { stderr?: unknown }).stderr;
  if (typeof stderr === "string" && stderr.length > 0) return error;
  const cwd = options?.cwd;
  if (cwd !== undefined && !existsSync(cwd)) return error;

  const failure = error as {
    message: string;
    code: string | number | undefined;
    gitMissing?: boolean;
  };
  failure.message = gitMissingMessage();
  failure.code = GIT_MISSING_CODE;
  failure.gitMissing = true;
  return error;
}
