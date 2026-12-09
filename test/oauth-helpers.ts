import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeOAuth {
  /** Base address of the "MCP server" (the same host serves the sign-in server, as in production). */
  baseUrl: string;
  issuer: string;
  /** What the server saw, for the assertions. */
  seen: {
    registrations: Record<string, unknown>[];
    authorizeQueries: URLSearchParams[];
    tokenForms: URLSearchParams[];
  };
  /** Access token lifetime handed out (seconds). */
  expiresIn: number;
  /** Refresh tokens the server still accepts; deleting one simulates revocation or reuse. */
  validRefreshTokens: Set<string>;
  /** Access tokens issued so far, in order. */
  issued: string[];
  /** Called with every access token issued (lets a test make an edge accept it at once). */
  onIssue?: (accessToken: string) => void;
  /** The access token of the last issue. */
  lastAccessToken(): string;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/**
 * Fake of what production has: the MCP server answering 401 with `resource_metadata`, the protected-resource
 * metadata, the authorization-server metadata (RFC 8414 with the path inserted) and a GoTrue-like OAuth server
 * (dynamic client registration, authorize with S256 only, authorization-code and rotating refresh-token grants).
 */
export async function startFakeOAuth(): Promise<FakeOAuth> {
  const seen: FakeOAuth["seen"] = { registrations: [], authorizeQueries: [], tokenForms: [] };
  const clients = new Map<string, { redirectUri: string }>();
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string }>();
  const validRefreshTokens = new Set<string>();
  const issued: string[] = [];
  const state = { expiresIn: 3600 };
  let origin = "";

  const issue = (clientId: string) => {
    const access = `at-${randomBytes(6).toString("hex")}`;
    const refresh = `rt-${randomBytes(6).toString("hex")}`;
    validRefreshTokens.add(refresh);
    issued.push(access);
    fake.onIssue?.(access);
    return { access_token: access, refresh_token: refresh, expires_in: state.expiresIn, token_type: "bearer", client_id: clientId };
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
    const path = url.pathname;
    if (path === "/campaigns" || path === "/builder") {
      return json(401, { error: "mcp_token_missing" }, {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${path}"`,
      });
    }
    if (path.startsWith("/.well-known/oauth-protected-resource/")) {
      return json(200, { resource: `${origin}${path.slice("/.well-known/oauth-protected-resource".length)}`, authorization_servers: [`${origin}/auth/v1`] });
    }
    if (path === "/.well-known/oauth-authorization-server/auth/v1") {
      return json(200, {
        issuer: `${origin}/auth/v1`,
        authorization_endpoint: `${origin}/auth/v1/oauth/authorize`,
        token_endpoint: `${origin}/auth/v1/oauth/token`,
        registration_endpoint: `${origin}/auth/v1/oauth/clients/register`,
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256", "plain"],
      });
    }
    if (path === "/auth/v1/oauth/clients/register" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { redirect_uris: string[] };
      seen.registrations.push(body);
      const clientId = `client-${randomBytes(4).toString("hex")}`;
      clients.set(clientId, { redirectUri: body.redirect_uris[0] as string });
      return json(201, { client_id: clientId });
    }
    if (path === "/auth/v1/oauth/authorize") {
      // the Caddy rule: only S256
      seen.authorizeQueries.push(url.searchParams);
      const clientId = url.searchParams.get("client_id") ?? "";
      const client = clients.get(clientId);
      if (url.searchParams.get("code_challenge_method") !== "S256") return json(400, { error: "invalid_request" });
      if (!client || client.redirectUri !== url.searchParams.get("redirect_uri")) return json(400, { error: "invalid_redirect_uri" });
      const code = `code-${randomBytes(6).toString("hex")}`;
      codes.set(code, { clientId, challenge: url.searchParams.get("code_challenge") ?? "", redirectUri: client.redirectUri });
      // the consent page is skipped: the "browser" is approved at once and redirected with code and state
      const back = new URL(client.redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { Location: back.href }).end();
      return;
    }
    if (path === "/auth/v1/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      seen.tokenForms.push(form);
      if (form.get("grant_type") === "authorization_code") {
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifierHash = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!entry || entry.clientId !== form.get("client_id") || entry.redirectUri !== form.get("redirect_uri") || entry.challenge !== verifierHash) {
          return json(400, { error: "invalid_grant" });
        }
        return json(200, issue(entry.clientId));
      }
      if (form.get("grant_type") === "refresh_token") {
        const refresh = form.get("refresh_token") ?? "";
        if (!validRefreshTokens.delete(refresh)) return json(400, { error: "invalid_grant" }); // rotated: it works once
        return json(200, issue(form.get("client_id") ?? ""));
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fake: FakeOAuth = {
    baseUrl: origin,
    issuer: `${origin}/auth/v1`,
    seen,
    get expiresIn() {
      return state.expiresIn;
    },
    set expiresIn(value: number) {
      state.expiresIn = value;
    },
    validRefreshTokens,
    issued,
    lastAccessToken: () => issued.at(-1) as string,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return fake;
}
