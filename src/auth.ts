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
      return value ? value : undefined;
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
}

/**
 * The session made by `lab019-mcp login`: the access token is renewed with the refresh token shortly before it
 * expires (and once after a 401). The server rotates the refresh token, so the new pair is saved at once; if
 * another bridge process renewed first, its pair is picked up from the store instead of failing.
 */
export function storedTokenProvider(options: StoredTokenOptions): TokenProvider {
  const now = options.now ?? Date.now;
  const skew = options.skewMs ?? 60_000;
  let current: StoredCredentials | undefined;
  let loaded = false;
  let inflight: Promise<boolean> | undefined;

  const load = async () => {
    current = await options.store.load(options.host);
    loaded = true;
  };
  const expiring = () => current?.expires_at !== undefined && current.expires_at - skew <= now();

  const renew = async (): Promise<boolean> => {
    const before = current?.access_token;
    const stored = await options.store.load(options.host);
    if (stored) current = stored;
    // another process (or a new login) already changed it, and the new token is good
    if (current && current.access_token !== before && !expiring()) return true;
    if (!current?.refresh_token) return false;
    const tried = current;
    try {
      const renewed = await refreshTokens(tried, options.fetchImpl, now);
      await options.store.save(options.host, renewed);
      current = renewed;
      return true;
    } catch (error) {
      if (error instanceof RefreshRejectedError) {
        // maybe another process used this refresh token first: its new pair is in the store
        const latest = await options.store.load(options.host);
        if (latest && latest.access_token !== tried.access_token) {
          current = latest;
          return true;
        }
      }
      return false;
    }
  };
  const renewOnce = () => (inflight ??= renew().finally(() => (inflight = undefined)));

  return {
    getToken: async () => {
      if (!loaded) await load();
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
