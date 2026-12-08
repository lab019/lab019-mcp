/**
 * Source of the Lab019 token. The bridge asks on every HTTP call (it never keeps the token in memory),
 * so revoking the token on the platform cuts the bridge on the next call, and a new source
 * (OAuth, keychain) plugs in here without touching anything else.
 */
export interface TokenProvider {
  /** The current personal or access token; `undefined` if there is no login. */
  getToken(): Promise<string | undefined> | string | undefined;
}

export class MissingTokenError extends Error {
  constructor() {
    super(
      "Not signed in to Lab019: set LAB019_TOKEN to the MCP personal token created in your Lab019 account.",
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
