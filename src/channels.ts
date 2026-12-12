/**
 * Channel registration bookkeeping: batching identify calls with the
 * subscriptions they carry, and remembering what already reached the server.
 *
 * Mirrors the native SDKs (payghaam-ios `IdentifyBatcher` / `ChannelRegistry`)
 * so every platform sends the same request shape for the same app behaviour.
 */

export type Subscription = { type: string; token: string } & Record<string, unknown>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type RegistryStore = {
  identity: string;
  entries: Record<string, { token: string; sentAt: number }>;
};

/**
 * Remembers which channel values this browser last delivered to the server, so
 * an unchanged one is not re-registered on every page load.
 *
 * Only the latest value per type is kept, so a changed value is never skipped:
 * A → B sends B, and A → B → A sends A again. Entries expire after
 * `refreshMs`, so a subscription deleted server-side comes back within a day
 * rather than never. Only the current user's entries are stored; switching
 * users re-sends each channel once, which is what links it to the new user.
 */
export class ChannelRegistry {
  constructor(
    private readonly storage: StorageLike | null,
    private readonly key = "payghaam:channels:v1",
    private readonly refreshMs = 24 * 3600 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  isFresh(identity: string, type: string, token: string): boolean {
    const store = this.load();
    const entry = store?.identity === identity ? store.entries[type] : undefined;
    return !!entry && entry.token === token && this.now() - entry.sentAt < this.refreshMs;
  }

  markSent(identity: string, subscriptions: Subscription[]): void {
    const loaded = this.load();
    const store: RegistryStore =
      loaded?.identity === identity ? loaded : { identity, entries: {} };
    const at = this.now();
    for (const sub of subscriptions) store.entries[sub.type] = { token: sub.token, sentAt: at };
    this.save(store);
  }

  forget(identity: string, type: string): void {
    const store = this.load();
    if (store?.identity !== identity) return;
    delete store.entries[type];
    this.save(store);
  }

  private load(): RegistryStore | null {
    try {
      const raw = this.storage?.getItem(this.key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as RegistryStore;
      return parsed && typeof parsed.identity === "string" && parsed.entries ? parsed : null;
    } catch {
      // Corrupt or blocked storage: behave as if nothing was registered.
      return null;
    }
  }

  private save(store: RegistryStore): void {
    try {
      this.storage?.setItem(this.key, JSON.stringify(store));
    } catch {
      // Storage blocked (private mode). Registrations just won't be skipped.
    }
  }
}

/** The user a request is for. Web always has an external id; React Native may be anonymous. */
export type Identity = { externalId?: string; anonymousId?: string };

/** The id the server resolves an identity to — what registrations are remembered under. */
export function identityKey(identity: Identity): string {
  return identity.externalId ?? `anon:${identity.anonymousId ?? ""}`;
}

export type IdentifyBatch = {
  identity: Identity;
  identityHash?: string;
  deviceContext: Record<string, unknown>;
  /** Keyed by type: the latest value for a type wins. */
  channels: Map<string, Subscription>;
};

export type BatchInput = {
  identityHash?: string;
  deviceContext?: Record<string, unknown>;
  channel?: Subscription;
};

/**
 * Coalesces an identify and the channel registrations made close to it into
 * one `POST /sdk/users` with a `subscriptions` array.
 *
 * The window is fixed from the first arrival, not reset by each new one, so a
 * steady trickle of calls cannot postpone the send indefinitely. A batch for a
 * different user is sent before a new one starts, so one user's channels never
 * ride another user's request.
 */
export class IdentifyBatcher {
  private batch: IdentifyBatch | null = null;
  private waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly send: (batch: IdentifyBatch) => Promise<void>,
    private readonly windowMs = 250,
  ) {}

  get hasPending(): boolean {
    return this.batch !== null;
  }

  /** Stage work and resolve (or reject) with the request that carries it. */
  async add(identity: Identity, input: BatchInput = {}): Promise<void> {
    await this.flushIfIdentityChanged(identity);
    // Stage and register the waiter in the same synchronous step, so the
    // window cannot send this work without settling this caller.
    return new Promise<void>((resolve, reject) => {
      this.stageNow(identity, input);
      this.waiters.push({ resolve, reject });
    });
  }

  /** Stage without waiting. Pair with `flush()` to send now. */
  async stage(identity: Identity, input: BatchInput = {}): Promise<void> {
    await this.flushIfIdentityChanged(identity);
    this.stageNow(identity, input);
  }

  private async flushIfIdentityChanged(identity: Identity): Promise<void> {
    if (this.batch && identityKey(this.batch.identity) !== identityKey(identity)) {
      await this.flush().catch(() => undefined);
    }
  }

  private stageNow(identity: Identity, input: BatchInput): void {
    const batch: IdentifyBatch =
      this.batch ?? (this.batch = { identity, deviceContext: {}, channels: new Map() });
    if (input.identityHash) batch.identityHash = input.identityHash;
    for (const [key, value] of Object.entries(input.deviceContext ?? {})) {
      // A session start must survive the merge: overwriting it with a later
      // non-session ping would silently drop a counted session.
      batch.deviceContext[key] =
        key === "sessionStart" ? batch.deviceContext[key] === true || value === true : value;
    }
    if (input.channel) batch.channels.set(input.channel.type, input.channel);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush().catch(() => undefined);
      }, this.windowMs);
    }
  }

  /** Send whatever is pending now. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.batch;
    if (!batch) return;
    // Detach before sending, so work staged during the request starts a fresh
    // batch instead of being lost when this one completes.
    this.batch = null;
    const waiters = this.waiters;
    this.waiters = [];
    try {
      await this.send(batch);
      waiters.forEach((w) => w.resolve());
    } catch (err) {
      waiters.forEach((w) => w.reject(err));
      throw err;
    }
  }
}
