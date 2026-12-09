import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MissingTokenError, type TokenProvider } from "./auth.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://mcp.lab019.ai";

/**
 * Packages published today. Only a HINT for help and error messages: the server decides which package
 * exists, so a new package works without a new release of this one.
 */
export const KNOWN_PACKAGES = [
  "campaigns",
  "builder",
  "channels",
  "voice",
  "attendance",
  "knowledge",
  "data",
  "content",
  "routines",
  "account",
  "essentials",
] as const;

/** The server answered 403 for the package: the token's role does not include it. */
export class PackageNotGrantedError extends Error {
  constructor(pkg: string) {
    super(
      `Your Lab019 token does not grant package ${JSON.stringify(pkg)} (HTTP 403): ` +
        "ask an administrator of your organization for a role that includes it, or connect only the packages you can use.",
    );
    this.name = "PackageNotGrantedError";
  }
}

/** Package names from the command-line arguments: separated by space or comma; a repeated name counts once. */
export function parsePackages(args: string[]): string[] {
  const names = args.flatMap((arg) => arg.split(/[,\s]+/)).filter(Boolean);
  return [...new Set(names)];
}

/** The server answered 404 for the package: it does not exist, or is not assembled yet. */
export class PackageNotFoundError extends Error {
  constructor(pkg: string, host: string) {
    super(
      `Unknown package ${JSON.stringify(pkg)}: ${host} has no package with that name (or it is not available yet). ` +
        `Known packages: ${KNOWN_PACKAGES.join(", ")}.`,
    );
    this.name = "PackageNotFoundError";
  }
}

export interface RemoteOptions {
  baseUrl: string;
  pkg: string;
  tokens: TokenProvider;
  /** Only for tests and the local edge; in normal use the global `fetch` is used. */
  fetchImpl?: typeof fetch;
}

export function remoteUrl(baseUrl: string, pkg: string): URL {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(pkg)) {
    throw new Error(`Invalid package name: ${JSON.stringify(pkg)}`);
  }
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/${pkg}`);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("The Lab019 server must use https (http only on localhost): the token never travels in clear text.");
  }
  return url;
}

/**
 * `fetch` that injects an `Authorization: Bearer` read at the time of each call. After a 401 it asks the token
 * source for a newer token (a renewed session) and retries the call once, only when the request can be sent again
 * (no stream body, not a `Request` object): the MCP SDK sends string bodies.
 */
export function authedFetch(tokens: TokenProvider, inner: typeof fetch = fetch): typeof fetch {
  const send = async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], token: string) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return inner(input, { ...init, headers });
  };
  return async (input, init) => {
    const token = await tokens.getToken();
    if (!token) throw new MissingTokenError();
    const response = await send(input, init, token);
    const body = init?.body as { getReader?: unknown } | null | undefined;
    const reusable = !(input instanceof Request) && !(body && typeof body === "object" && "getReader" in body);
    if (response.status !== 401 || !tokens.refresh || !reusable) return response;
    if (!(await tokens.refresh())) return response;
    const renewed = await tokens.getToken();
    if (!renewed || renewed === token) return response;
    await response.body?.cancel().catch(() => undefined);
    return send(input, init, renewed);
  };
}

/** MCP client for the remote server `<baseUrl>/<package>` (streamable HTTP). */
export async function connectRemote(options: RemoteOptions): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(remoteUrl(options.baseUrl, options.pkg), {
    fetch: authedFetch(options.tokens, options.fetchImpl),
  });
  const client = new Client({ name: "lab019-mcp", version: VERSION }, { capabilities: {} });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 404) throw new PackageNotFoundError(options.pkg, new URL(options.baseUrl).host);
    if (code === 403) throw new PackageNotGrantedError(options.pkg);
    throw error;
  }
  return client;
}
