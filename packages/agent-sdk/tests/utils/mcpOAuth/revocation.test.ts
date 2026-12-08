import { describe, it, expect, vi } from "vitest";
import { revokeOAuthTokens } from "@/utils/mcpOAuth/revocation.js";

const ENDPOINT = "https://auth.plane.so/revoke";

const logger = () => ({ warn: vi.fn(), debug: vi.fn() });

/** A fetch double that answers with the given status and body, in order. */
const respondWith = (...replies: Array<{ status: number; body?: string }>) => {
  const fetchImpl = vi.fn(async () => {
    const next = replies.shift() ?? { status: 500 };
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      text: async () => next.body ?? "",
    } as unknown as Response;
  });
  return fetchImpl;
};

/** The requests the double saw, typed as the pairs the code passed. */
const callsOf = (fetchImpl: ReturnType<typeof respondWith>) =>
  fetchImpl.mock.calls as unknown as Array<[URL, RequestInit]>;

/** The form the request posted, so the assertions read like the wire. */
const postedBody = (fetchImpl: ReturnType<typeof respondWith>, call = 0) =>
  new URLSearchParams(String(callsOf(fetchImpl)[call]?.[1].body));

describe("revokeOAuthTokens", () => {
  it("revokes the refresh token first and stops once the server confirms", async () => {
    const fetchImpl = respondWith({ status: 200 });
    const log = logger();

    await expect(
      revokeOAuthTokens({
        endpoint: ENDPOINT,
        clientId: "dcr-client",
        tokens: { access_token: "at", refresh_token: "rt" },
        fetchImpl,
        logger: log,
      }),
    ).resolves.toEqual({ revoked: true });

    // One request: revoking the refresh token usually takes the access token
    // with it (RFC 7009 §2.1), and the access token is short-lived anyway.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = callsOf(fetchImpl)[0]!;
    expect(String(url)).toBe(ENDPOINT);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(postedBody(fetchImpl).get("token")).toBe("rt");
    expect(postedBody(fetchImpl).get("token_type_hint")).toBe("refresh_token");
    // A public client has no secret, but the server still has to know who asks.
    expect(postedBody(fetchImpl).get("client_id")).toBe("dcr-client");
  });

  it("revokes the access token when there is no refresh token", async () => {
    const fetchImpl = respondWith({ status: 200 });

    await expect(
      revokeOAuthTokens({
        endpoint: ENDPOINT,
        tokens: { access_token: "at" },
        fetchImpl,
        logger: logger(),
      }),
    ).resolves.toEqual({ revoked: true });

    expect(postedBody(fetchImpl).get("token")).toBe("at");
    expect(postedBody(fetchImpl).get("token_type_hint")).toBe("access_token");
    // No client id configured: nothing to send, and not an empty `client_id=`.
    expect(postedBody(fetchImpl).has("client_id")).toBe(false);
  });

  it("still tries the access token after the refresh token is refused", async () => {
    const fetchImpl = respondWith(
      { status: 400, body: '{"error":"unsupported_token_type"}' },
      { status: 200 },
    );

    await expect(
      revokeOAuthTokens({
        endpoint: ENDPOINT,
        tokens: { access_token: "at", refresh_token: "rt" },
        fetchImpl,
        logger: logger(),
      }),
    ).resolves.toEqual({ revoked: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(postedBody(fetchImpl, 1).get("token_type_hint")).toBe(
      "access_token",
    );
  });

  it("counts a 200 for an unknown token as revoked", async () => {
    // RFC 7009 §2.2 requires a 200 for tokens the server does not know, and "it
    // cannot be used any more" is exactly what the user asked for.
    const fetchImpl = respondWith({ status: 200 });

    await expect(
      revokeOAuthTokens({
        endpoint: ENDPOINT,
        tokens: { access_token: "already-gone" },
        fetchImpl,
        logger: logger(),
      }),
    ).resolves.toEqual({ revoked: true });
  });

  it("reports not revoked when the server refuses, with its answer attached", async () => {
    // 400 is what a server that simply does not implement RFC 7009 answers. The
    // token may still work, so the word 撤销 must not appear.
    const fetchImpl = respondWith(
      { status: 400, body: "unsupported" },
      { status: 400, body: "unsupported" },
    );

    const outcome = await revokeOAuthTokens({
      endpoint: ENDPOINT,
      tokens: { access_token: "at", refresh_token: "rt" },
      fetchImpl,
      logger: logger(),
    });

    expect(outcome).toEqual({
      revoked: false,
      reason: "HTTP 400（unsupported）",
    });
  });

  it("reports not revoked when the request never reaches the server", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:443");
    }) as unknown as ReturnType<typeof respondWith>;

    await expect(
      revokeOAuthTokens({
        endpoint: ENDPOINT,
        tokens: { access_token: "at" },
        fetchImpl,
        logger: logger(),
      }),
    ).resolves.toEqual({
      revoked: false,
      reason: "connect ECONNREFUSED 127.0.0.1:443",
    });
  });

  it("does not call anything when there is nothing to revoke", async () => {
    const fetchImpl = respondWith({ status: 200 });

    await expect(
      // A credential entry that never got a token written into it.
      revokeOAuthTokens({
        endpoint: ENDPOINT,
        tokens: { access_token: "" },
        fetchImpl,
        logger: logger(),
      }),
    ).resolves.toEqual({ revoked: false, reason: "没有可撤销的令牌" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not call a malformed endpoint", async () => {
    const fetchImpl = respondWith({ status: 200 });

    const outcome = await revokeOAuthTokens({
      endpoint: "not a url",
      tokens: { access_token: "at" },
      fetchImpl,
      logger: logger(),
    });

    expect(outcome.revoked).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps a server's error page out of the sentence", async () => {
    // The body is prose from a machine we do not control: 200 characters is the
    // most that can reach a user's screen.
    const fetchImpl = respondWith({ status: 502, body: "x".repeat(5000) });

    const outcome = await revokeOAuthTokens({
      endpoint: ENDPOINT,
      tokens: { access_token: "at" },
      fetchImpl,
      logger: logger(),
    });

    expect(outcome.revoked).toBe(false);
    expect(!outcome.revoked && outcome.reason.length < 260).toBe(true);
  });
});
