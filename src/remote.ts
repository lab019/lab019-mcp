import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MissingTokenError, type TokenProvider } from "./auth.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://mcp.lab019.ai";

export interface RemoteOptions {
  baseUrl: string;
  pkg: string;
  tokens: TokenProvider;
  /** Só para testes e para a borda local; em uso normal fica o `fetch` global. */
  fetchImpl?: typeof fetch;
}

export function remoteUrl(baseUrl: string, pkg: string): URL {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(pkg)) {
    throw new Error(`Nome de pacote inválido: ${JSON.stringify(pkg)}`);
  }
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/${pkg}`);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("O servidor do Lab019 precisa ser https (http só em localhost): o token não vai em texto claro.");
  }
  return url;
}

/** `fetch` que injeta `Authorization: Bearer` lido na hora de cada chamada. */
export function authedFetch(tokens: TokenProvider, inner: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const token = await tokens.getToken();
    if (!token) throw new MissingTokenError();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return inner(input, { ...init, headers });
  };
}

/** Cliente MCP do servidor remoto `<baseUrl>/<pacote>` (streamable HTTP). */
export async function connectRemote(options: RemoteOptions): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(remoteUrl(options.baseUrl, options.pkg), {
    fetch: authedFetch(options.tokens, options.fetchImpl),
  });
  const client = new Client({ name: "lab019-mcp", version: VERSION }, { capabilities: {} });
  await client.connect(transport);
  return client;
}
