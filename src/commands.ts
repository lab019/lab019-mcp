import type { ClientCache, CredentialStore } from "./credentials.js";
import { login } from "./login.js";
import { OAuthError } from "./oauth.js";

export const COMMANDS = ["login", "logout", "status"] as const;
export type CommandName = (typeof COMMANDS)[number];

export function isCommand(arg: string | undefined): arg is CommandName {
  return COMMANDS.includes(arg as CommandName);
}

export interface CommandContext {
  baseUrl: string;
  store: CredentialStore;
  /** Remembers the registered sign-in client across logins and logouts. */
  clients?: ClientCache;
  callbackPort?: number;
  /** Messages for the person. */
  out: (message: string) => void;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => void | Promise<void>;
  readLine?: (prompt: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** `lab019-mcp login [--no-browser] [package]`, `logout` and `status`. Resolves with the process exit code. */
export async function runCommand(name: CommandName, args: string[], ctx: CommandContext): Promise<number> {
  const host = new URL(ctx.baseUrl).host;
  if (name === "login") {
    const noBrowser = args.includes("--no-browser");
    const pkg = args.find((arg) => !arg.startsWith("-")) ?? "campaigns";
    try {
      const result = await login({
        baseUrl: ctx.baseUrl,
        pkg,
        store: ctx.store,
        noBrowser,
        fetchImpl: ctx.fetchImpl,
        openBrowser: ctx.openBrowser,
        readLine: ctx.readLine,
        out: ctx.out,
        clients: ctx.clients,
        callbackPort: ctx.callbackPort,
      });
      ctx.out(`Signed in to ${host}. Session saved in the ${result.kind === "keychain" ? "system keychain" : `file ${result.location}`}.`);
      if (result.note) ctx.out(`Note: ${result.note}.`);
      if (result.kind === "file") {
        ctx.out("The file is readable only by your user, but it is a plain file: anyone who can read your files can read the session.");
      }
      return 0;
    } catch (error) {
      const message = error instanceof OAuthError ? error.message : String((error as Error).message ?? error);
      ctx.out(`Sign-in failed: ${message.length > 300 ? `${message.slice(0, 300)}…` : message}`);
      return 1;
    }
  }
  if (name === "logout") {
    try {
      await ctx.store.clear(host);
    } catch (error) {
      ctx.out(`Sign-out incomplete: ${(error as Error).message}`);
      return 1;
    }
    ctx.out(
      `Signed out of ${host} on this computer: the saved session was deleted. ` +
        "To cut access on the platform too, revoke the connection in your Lab019 account.",
    );
    return 0;
  }
  // status: where the login is and until when; never the token
  const env = ctx.env ?? process.env;
  if (env.LAB019_TOKEN?.trim()) ctx.out("LAB019_TOKEN is set: it is used before any saved session.");
  let stored: Awaited<ReturnType<typeof ctx.store.load>>;
  try {
    stored = await ctx.store.load(host);
  } catch (error) {
    ctx.out(`Cannot read the saved session: ${(error as Error).message}`);
    return 1;
  }
  if (!stored) {
    ctx.out(`No saved session for ${host}. Run \`npx lab019-mcp login\`.`);
    return env.LAB019_TOKEN?.trim() ? 0 : 1;
  }
  const now = (ctx.now ?? Date.now)();
  const expiry =
    stored.expires_at === undefined
      ? "expiry unknown"
      : stored.expires_at > now
        ? `access token valid for ${Math.round((stored.expires_at - now) / 60_000)} more minutes`
        : "access token expired (renewed on the next call)";
  ctx.out(`Signed in to ${host} (${expiry}; ${stored.refresh_token ? "renewable" : "not renewable: run login again when it expires"}).`);
  return 0;
}
