import type { Subscription } from "./channels.js";

export const DEFAULT_BASE_URL = "https://api.payghaam.com/api";

/**
 * Header the API's IdentityVerificationGuard reads the per-user HMAC from.
 *
 * It used to ride in the identify body as `identityHash`, which the guard
 * never looks at: every request naming a user on a project with Identity
 * Verification on came back 403, and tags, events and push registration
 * failed with it.
 */
const IDENTITY_HASH_HEADER = "x-payghaam-identity-hash";

/** Thrown for a non-2xx response so callers can read the status. */
export class PayghaamApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PayghaamApiError";
  }
}

/**
 * Thin `fetch` wrapper over the Payghaam SDK REST surface.
 *
 * Everything here is fire-and-forget from the app's point of view: the API
 * buffers identify/subscription/tag/event writes and returns 202, so a slow
 * response should never block a UI. The one exception is subscription
 * registration, whose result the caller needs in order to report success.
 */
export class ApiClient {
  private readonly baseUrl: string;

  constructor(
    private readonly apiKey: string,
    baseUrl?: string,
  ) {
    this.baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  /**
   * `identityHash` is passed per call rather than held here, so a request is
   * always signed for the user it names — a tag flush or batch that leaves
   * during logout still carries the hash of the user logging out.
   */
  private async request(
    path: string,
    method: string,
    body?: unknown,
    identityHash?: string | null,
  ): Promise<unknown> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        // X-Api-Key rather than Authorization: the guard accepts either, and
        // this one does not collide with an app's own auth header on the same
        // origin.
        "x-api-key": this.apiKey,
        ...(identityHash ? { [IDENTITY_HASH_HEADER]: identityHash } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      keepalive: true,
    });
    if (!res.ok) {
      throw new PayghaamApiError(res.status, `Payghaam API ${res.status} on ${method} ${path}`);
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  /**
   * `subscriptions` carries every channel for this user in the same request:
   * the server upserts each one in the transaction it uses for
   * /sdk/subscriptions, so registering push alongside login costs no extra call.
   */
  identify(
    externalId: string,
    identityHash?: string | null,
    subscriptions?: Subscription[],
  ): Promise<unknown> {
    return this.request(
      "/sdk/users",
      "POST",
      { externalId, ...(subscriptions?.length ? { subscriptions } : {}) },
      identityHash,
    );
  }

  updateTags(
    externalId: string,
    tags: Record<string, unknown>,
    identityHash?: string | null,
  ): Promise<unknown> {
    return this.request("/sdk/tags", "PUT", { externalId, tags }, identityHash);
  }

  trackEvent(
    externalId: string | null,
    name: string,
    properties?: Record<string, unknown>,
    identityHash?: string | null,
  ): Promise<unknown> {
    return this.request(
      "/sdk/events",
      "POST",
      {
        name,
        ...(externalId ? { externalId } : {}),
        ...(properties ? { properties } : {}),
      },
      // An anonymous event names no user, and the guard does not check it.
      externalId ? identityHash : undefined,
    );
  }

  /** Delivery / engagement receipt. Best-effort; see the note in taps.ts. */
  reportReceipt(messageId: string, type: "delivered" | "opened"): Promise<unknown> {
    return this.request("/sdk/receipts", "POST", { messageId, type });
  }

  optOut(endpoint: string): Promise<unknown> {
    return this.request("/sdk/opt-out", "POST", { type: "WEB_PUSH", token: endpoint });
  }
}
