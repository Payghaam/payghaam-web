import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Payghaam } from "./index.js";

/**
 * Identity Verification, checked at the `fetch` boundary. The API reads the
 * per-user HMAC from the `x-payghaam-identity-hash` header only; this SDK used
 * to send it in the identify body, so every request naming a user on a
 * verified project was rejected.
 */
describe("identity hash on the wire", () => {
  type Call = { url: string; hash: string | undefined; body: Record<string, unknown> };
  let calls: Call[];
  let values: Map<string, string>;

  function init() {
    Payghaam.initialize({ apiKey: "ek_client_test", baseUrl: "https://api.test/api", quiet: true });
  }

  beforeEach(() => {
    calls = [];
    values = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
      removeItem: (k: string) => void values.delete(k),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
          url,
          hash: headers["x-payghaam-identity-hash"],
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }),
    );
    init();
  });

  afterEach(() => {
    Payghaam.logout();
    vi.unstubAllGlobals();
  });

  it("sends the hash as a header on identify, not in the body", async () => {
    await Payghaam.login("alice", "hash-a");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.test/api/sdk/users");
    expect(calls[0]!.hash).toBe("hash-a");
    expect(calls[0]!.body).not.toHaveProperty("identityHash");
  });

  it("signs tags and events for the logged-in user", async () => {
    await Payghaam.login("alice", "hash-a");
    calls = [];
    await Payghaam.addTag("plan", "pro");
    await Payghaam.flushTags();
    await Payghaam.trackEvent("purchase");
    expect(calls.map((c) => [new URL(c.url).pathname.replace(/^\/api/, ""), c.hash])).toEqual([
      ["/sdk/tags", "hash-a"],
      ["/sdk/events", "hash-a"],
    ]);
  });

  it("keeps the hash across a reload, because the user id is kept too", async () => {
    await Payghaam.login("alice", "hash-a");
    calls = [];
    init(); // a fresh page load reads the stored identity
    await Payghaam.trackEvent("opened_app");
    expect(calls[0]!.body.externalId).toBe("alice");
    expect(calls[0]!.hash).toBe("hash-a");
  });

  it("logging in again as the same user without a hash keeps it; another user does not inherit it", async () => {
    await Payghaam.login("alice", "hash-a");
    await Payghaam.login("alice");
    expect(calls.at(-1)!.hash).toBe("hash-a");
    await Payghaam.login("bob");
    expect(calls.at(-1)!.body.externalId).toBe("bob");
    expect(calls.at(-1)!.hash).toBeUndefined();
  });

  it("tags flushed by logout are still signed for the user logging out, and nothing is signed after", async () => {
    await Payghaam.login("alice", "hash-a");
    calls = [];
    await Payghaam.addTag("plan", "pro");
    Payghaam.logout();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.test/api/sdk/tags");
    expect(calls[0]!.hash).toBe("hash-a");
    expect(values.has("payghaam:identityHash")).toBe(false);

    calls = [];
    await Payghaam.trackEvent("anonymous_view");
    expect(calls[0]!.body).not.toHaveProperty("externalId");
    expect(calls[0]!.hash).toBeUndefined();
  });
});
