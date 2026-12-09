import { execFileAsyncHidden } from "wave-agent-sdk";

/**
 * Hand an authorization URL to this machine's browser.
 *
 * Shaped after Claude Code's `utils/browser.ts openBrowser`: `$BROWSER` wins
 * everywhere, Windows goes through `rundll32 url,OpenURL`, everything else uses
 * `open` / `xdg-open`.
 *
 * The Windows branch is not cosmetic. `cmd /c start "" <url>` is a *shell*
 * command line, so an authorization URL is cut at its first `&`
 * (`…?client_id=x&state=y` arrives as `…?client_id=x` and the browser opens a
 * different page). `rundll32` is launched with `execFile` — no shell — and the
 * URL travels as one argv entry, `&` and `?` untouched.
 *
 * Failures are ignored on purpose: the URL is also shown on screen, so a machine
 * with no browser still has a manual way forward.
 */
export function openBrowser(url: string): void {
  const browser = process.env.BROWSER;
  if (browser) {
    execFileAsyncHidden(browser, [url]).catch(() => {});
    return;
  }
  if (process.platform === "win32") {
    execFileAsyncHidden("rundll32", ["url,OpenURL", url]).catch(() => {});
    return;
  }
  execFileAsyncHidden(process.platform === "darwin" ? "open" : "xdg-open", [
    url,
  ]).catch(() => {});
}
