import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelRegistry, IdentifyBatcher, type IdentifyBatch } from "./channels.js";
import { Payghaam } from "./index.js";

function memoryStorage() {
  const store: Record<string, string> = {};
  return {
    store,
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => {
      store[k] = v;
    },
    removeItem: (k: string) => {
      delete store[k];
    },
  };
}

describe("ChannelRegistry", () => {
  let clock = 1_800_000_000_000;
  const registry = (storage = memoryStorage()) =>
    new ChannelRegistry(storage, "k", 24 * 3600 * 1000, () => clock);
  const push = (token: string) => [{ type: "WEB_PUSH", token }];

  it("skips the same value within a day", () => {
    const r = registry();
    expect(r.isFresh("alice", "WEB_PUSH", "e1")).toBe(false);
    r.markSent("alice", push("e1"));
    expect(r.isFresh("alice", "WEB_PUSH", "e1")).toBe(true);
  });

  it("sends a changed value, and switching back to an earlier one", () => {
    const r = registry();
    r.markSent("alice", push("e1"));
    expect(r.isFresh("alice", "WEB_PUSH", "e2")).toBe(false);
    r.markSent("alice", push("e2"));
    expect(r.isFresh("alice", "WEB_PUSH", "e1")).toBe(false);
  });

  it("re-sends an unchanged value after a day", () => {
    const r = registry();
    r.markSent("alice", push("e1"));
    clock += 24 * 3600 * 1000;
    expect(r.isFresh("alice", "WEB_PUSH", "e1")).toBe(false);
  });

  it("never skips for another user, and forget re-enables the same value", () => {
    const r = registry();
    r.markSent("alice", push("e1"));
    expect(r.isFresh("bob", "WEB_PUSH", "e1")).toBe(false);
    r.forget("alice", "WEB_PUSH");
    expect(r.isFresh("alice", "WEB_PUSH", "e1")).toBe(false);
  });

  it("treats corrupt or missing storage as empty", () => {
    const storage = memoryStorage();
    storage.store.k = "{not json";
    expect(registry(storage).isFresh("alice", "WEB_PUSH", "e1")).toBe(false);
    const blocked = new ChannelRegistry(null);
    blocked.markSent("alice", push("e1"));
    expect(blocked.isFresh("alice", "WEB_PUSH", "e1")).toBe(false);
  });
});

describe("IdentifyBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("merges work inside the window into one request, latest value per type winning", async () => {
    const sent: IdentifyBatch[] = [];
    const b = new IdentifyBatcher(async (batch) => void sent.push(batch), 250);

    const all = Promise.all([
      b.add({ externalId: "alice" }, { channel: { type: "WEB_PUSH", token: "old" } }),
      b.add({ externalId: "alice" }, { channel: { type: "WEB_PUSH", token: "new" } }),
      b.add({ externalId: "alice" }, { identityHash: "h" }),
    ]);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(250);
    await all;

    expect(sent).toHaveLength(1);
    expect(sent[0]!.identityHash).toBe("h");
    expect([...sent[0]!.channels.values()]).toEqual([{ type: "WEB_PUSH", token: "new" }]);
  });

  it("sends a different user's pending batch first", async () => {
    const sent: IdentifyBatch[] = [];
    const b = new IdentifyBatcher(async (batch) => void sent.push(batch), 250);

    await b.stage({ externalId: "alice" }, { channel: { type: "WEB_PUSH", token: "a" } });
    const bob = b.add({ externalId: "bob" }, { channel: { type: "WEB_PUSH", token: "b" } });
    await vi.advanceTimersByTimeAsync(250);
    await bob;

    expect(sent.map((s) => s.identity.externalId)).toEqual(["alice", "bob"]);
  });

  it("rejects every caller in a failed batch", async () => {
    const b = new IdentifyBatcher(async () => {
      throw new Error("400");
    }, 250);
    const one = b.add({ externalId: "alice" }, { channel: { type: "WEB_PUSH", token: "a" } });
    const two = b.add({ externalId: "alice" }, { identityHash: "h" });
    const settled = Promise.allSettled([one, two]);
    await vi.advanceTimersByTimeAsync(250);
    expect((await settled).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  });

  it("keeps a session start when a later identify in the window has none", async () => {
    const sent: IdentifyBatch[] = [];
    const b = new IdentifyBatcher(async (batch) => void sent.push(batch), 250);
    const anon = { anonymousId: "anon-1" };
    const all = Promise.all([
      b.add(anon, { deviceContext: { sessionStart: true, os: "web" } }),
      b.add(anon, { deviceContext: { language: "en" } }),
    ]);
    await vi.advanceTimersByTimeAsync(250);
    await all;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.deviceContext).toEqual({ sessionStart: true, os: "web", language: "en" });
  });

  it("flush sends now and is a no-op when nothing is pending", async () => {
    const send = vi.fn(async () => undefined);
    const b = new IdentifyBatcher(send, 60_000);
    await b.flush();
    expect(send).not.toHaveBeenCalled();
    await b.stage({ externalId: "alice" });
    await b.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(b.hasPending).toBe(false);
  });
});

/** The public API, checked at the `fetch` boundary. */
describe("Payghaam web channel registration on the wire", () => {
  type Call = { url: string; body: Record<string, unknown> };
  let calls: Call[];
  let storage: ReturnType<typeof memoryStorage>;
  const endpoint = "https://push.example/ep-1";

  const identifyCalls = () => calls.filter((c) => c.url.endsWith("/sdk/users"));

  function stubBrowserPush(currentEndpoint: string) {
    const key = new Uint8Array([1, 2, 3, 4]).buffer;
    const subscription = { endpoint: currentEndpoint, getKey: () => key, unsubscribe: async () => true };
    const registration = {
      pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription },
    };
    vi.stubGlobal("window", { PushManager: class {}, Notification: class {}, addEventListener: () => {} });
    vi.stubGlobal("navigator", {
      userAgent: "test-agent",
      serviceWorker: {
        register: async () => registration,
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
        addEventListener: () => {},
      },
    });
    vi.stubGlobal("Notification", { requestPermission: async () => "granted", permission: "granted" });
  }

  beforeEach(() => {
    calls = [];
    storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/sdk/web-push/key")) {
          return new Response(JSON.stringify({ vapidPublicKey: "BAAA" }), { status: 200 });
        }
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : {} });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }),
    );
    stubBrowserPush(endpoint);
    Payghaam.initialize({ apiKey: "ek_client_test", baseUrl: "https://api.test/api", quiet: true });
  });

  afterEach(() => {
    Payghaam.logout();
    vi.unstubAllGlobals();
  });

  it("registers the subscription through identify, and a repeat on the next page load sends nothing", async () => {
    await Payghaam.login("alice");
    calls = [];

    const first = Payghaam.requestPushPermission();
    await new Promise((r) => setTimeout(r, 300));
    expect((await first).ok).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.test/api/sdk/users");
    expect(calls[0]!.body.subscriptions).toEqual([
      expect.objectContaining({ type: "WEB_PUSH", token: endpoint, webP256dh: expect.any(String), webAuth: expect.any(String) }),
    ]);

    calls = [];
    expect((await Payghaam.requestPushPermission()).ok).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("login carries the browser's known subscription in its one identify", async () => {
    await Payghaam.login("alice");
    const pending = Payghaam.requestPushPermission();
    await new Promise((r) => setTimeout(r, 300));
    await pending;
    calls = [];

    await Payghaam.login("alice");
    expect(identifyCalls()).toHaveLength(1);
    expect(identifyCalls()[0]!.body.subscriptions).toEqual([expect.objectContaining({ type: "WEB_PUSH", token: endpoint })]);
  });

  it("a changed endpoint is registered right away", async () => {
    await Payghaam.login("alice");
    let pending = Payghaam.requestPushPermission();
    await new Promise((r) => setTimeout(r, 300));
    await pending;

    stubBrowserPush("https://push.example/ep-2");
    calls = [];
    pending = Payghaam.requestPushPermission();
    await new Promise((r) => setTimeout(r, 300));
    await pending;

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.subscriptions).toEqual([expect.objectContaining({ token: "https://push.example/ep-2" })]);
  });

  it("a rejected registration surfaces as subscribe_failed, as before", async () => {
    await Payghaam.login("alice");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/sdk/web-push/key")
          ? new Response(JSON.stringify({ vapidPublicKey: "BAAA" }), { status: 200 })
          : new Response("bad", { status: 400 }),
      ),
    );
    const pending = Payghaam.requestPushPermission();
    await new Promise((r) => setTimeout(r, 300));
    const result = await pending;
    expect(result).toEqual(expect.objectContaining({ ok: false, reason: "subscribe_failed" }));
  });
});
