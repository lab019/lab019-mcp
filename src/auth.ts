import { refreshTokens, RefreshRejectedError } from "./oauth.js";
import type { CredentialStore, StoredCredentials } from "./credentials.js";

/**
 * Source of the Lab019 token. The bridge asks on every HTTP call (it never keeps the token on its own),
 * so revoking the token on the platform cuts the bridge on the next call.
 */
export interface TokenProvider {
  /** The current personal or access token; `undefined` if there is no login. */
  getToken(): Promise<string | undefined> | string | undefined;
  /**
   * Called after the server answered 401: tries to get a newer token (renews the session, or picks up a
   * login made meanwhile by another process). `true` means the token changed and the call may be retried once.
   */
  refresh?(): Promise<boolean>;
}

export class MissingTokenError extends Error {
  constructor() {
    super(
      "Not signed in to Lab019: run `npx lab019-mcp login`, or set LAB019_TOKEN to the MCP personal token created in your Lab019 account.",
    );
    this.name = "MissingTokenError";
  }
}

/** Login by `LAB019_TOKEN` (the phase 1 personal token), read from the environment on every use. */
export function envTokenProvider(env: NodeJS.ProcessEnv = process.env): TokenProvider {
  return {
    getToken: () => {
      const value = env.LAB019_TOKEN?.trim();
      // a literal `${user_config...}` is the .mcpb client leaving the empty field unsubstituted: no token was given
      return value && !value.startsWith("${") ? value : undefined;
    },
  };
}

export interface StoredTokenOptions {
  store: CredentialStore;
  /** Host of the Lab019 server (the key of the login in the store). */
  host: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Renew this long before the access token expires (default 60 s). */
  skewMs?: number;
  /** How long to wait for another process's renewal to land in the store (default 3 x 300 ms). */
  retryDelayMs?: number;
  /** Where warnings go (stderr by default). */
  warn?: (message: string) => void;
}

/**
 * The session made by `lab019-mcp login`: the access token is renewed with the refresh token shortly before it
 * expires (and once after a 401). The server rotates the refresh token, so the new pair is kept in memory first and
 * saved at once; if another bridge process renewed first, its pair is picked up from the store instead of failing.
 * The store is looked at again from time to time: a logout (or a new login) made meanwhile is honored, and a logout is
 * never undone by a renewal.
 */
export function storedTokenProvider(options: StoredTokenOptions): TokenProvider {
  const now = options.now ?? Date.now;
  const skew = options.skewMs ?? 60_000;
  const retryDelay = options.retryDelayMs ?? 300;
  const warn = options.warn ?? ((message: string) => void process.stderr.write(`lab019-mcp: ${message}\n`));
  const LOOK_AGAIN_MS = 30_000;
  const COOLDOWN_MS = 30_000;
  let current: StoredCredentials | undefined;
  let loadedAt: number | undefined;
  let unsaved = false; // the renewed pair could not be written: it is the only good one, do not replace it with the store's
  let cooldownUntil = 0;
  let inflight: Promise<boolean> | undefined;

  const expiring = () => current?.expires_at !== undefined && current.expires_at - skew <= now();
  const load = async () => {
    let stored: StoredCredentials | undefined;
    try {
      stored = await options.store.load(options.host);
    } catch {
      // The store cannot be read right now (locked keychain...): that is not a logout. Keep what is in memory.
      loadedAt = now();
      return;
    }
    loadedAt = now();
    if (!stored) {
      current = undefined; // never signed in, or signed out meanwhile
      unsaved = false;
    } else if (!unsaved && stored.access_token !== current?.access_token) {
      current = stored; // a new login, or another process's renewal
    }
  };

  const renew = async (): Promise<boolean> => {
    const before = current?.access_token;
    await load();
    if (!current) return false; // signed out: a renewal must not bring the login back
    if (current.access_token !== before && !expiring()) return true; // someone else already changed it, and it is good
    if (!current.refresh_token || now() < cooldownUntil) return false;
    const tried = current;
    try {
      const renewed = await refreshTokens(tried, options.fetchImpl, now);
      current = renewed; // in memory first: the old refresh token is spent now
      // The store may have changed while the server was answering: a logout must not be undone by this save, and
      // a new login (or another process's renewal) must not be overwritten by this older pair.
      let latest: StoredCredentials | undefined;
      let readable = true;
      try {
        latest = await options.store.load(options.host);
      } catch {
        readable = false; // cannot tell: do not drop the only good pair
      }
      if (readable && !unsaved) {
        if (!latest) {
          current = undefined;
          return false;
        }
        if (latest.access_token !== tried.access_token) {
          current = latest;
          return true;
        }
      }
      try {
        await options.store.save(options.host, renewed);
        unsaved = false;
      } catch (error) {
        unsaved = true;
        warn(`could not save the renewed session (${(error as Error).message}); it is kept only while this process runs.`);
      }
      return true;
    } catch (error) {
      if (error instanceof RefreshRejectedError) {
        // maybe another process used this refresh token first: its new pair lands in the store a moment later
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const latest = await options.store.load(options.host).catch(() => undefined);
          if (latest && latest.access_token !== tried.access_token) {
            current = latest;
            unsaved = false;
            return true;
          }
          if (retryDelay > 0) await new Promise((resolve) => setTimeout(resolve, retryDelay));
        }
        cooldownUntil = now() + COOLDOWN_MS; // a spent refresh token is not tried again on every call
      } else {
        cooldownUntil = now() + COOLDOWN_MS; // the server is busy or unreachable: do not hammer it on every call
      }
      return false;
    }
  };
  const renewOnce = () => (inflight ??= renew().finally(() => (inflight = undefined)));

  return {
    getToken: async () => {
      if (loadedAt === undefined || now() - loadedAt > LOOK_AGAIN_MS) await load();
      if (current && expiring()) await renewOnce();
      return current?.access_token;
    },
    refresh: () => renewOnce(),
  };
}

/** `LAB019_TOKEN` wins when set (explicit); otherwise the session of `lab019-mcp login`. */
export function combineTokenProviders(env: TokenProvider, stored: TokenProvider): TokenProvider {
  return {
    getToken: async () => (await env.getToken()) ?? (await stored.getToken()),
    refresh: async () => ((await env.getToken()) ? false : ((await stored.refresh?.()) ?? false)),
  };
}
