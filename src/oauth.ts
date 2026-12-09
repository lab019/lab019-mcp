import { createHash, randomBytes } from "node:crypto";
import type { StoredCredentials } from "./credentials.js";
import { VERSION } from "./version.js";

/** Endpoints of the authorization server that guards `mcp.lab019.ai` (Lab019's own sign-in server). */
export interface OAuthEndpoints {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
}

/** A sign-in step failed. The message is safe to print: it never carries a token or a code. */
export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthError";
  }
}

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const TIMEOUT_MS = 15_000;
const PACKAGE_NAME = /^[a-z0-9][a-z0-9_-]*$/i;

/** Every call of the sign-in: bounded in time and never following a redirect (it would carry the code or the refresh token along). */
const guarded = (init: RequestInit = {}): RequestInit => ({ ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });

/** A short, printable code out of what a server sent as `error`: no escape sequences, no long text. */
function safeCode(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : "";
}

/** https only (http on localhost, and only when `allowLoopback`): the sign-in never travels in clear text. */
function requireSecure(raw: unknown, what: string, allowLoopback = true): URL {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new OAuthError(`The authorization server sent an invalid ${what}.`);
  }
  if (url.protocol !== "https:" && !(allowLoopback && url.protocol === "http:" && LOOPBACK.includes(url.hostname))) {
    throw new OAuthError(`The ${what} of the authorization server must use https (http only on localhost).`);
  }
  return url;
}

async function getJson(fetchImpl: typeof fetch, url: URL, what: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(url, guarded({ headers: { Accept: "application/json", "User-Agent": `lab019-mcp/${VERSION}` } }));
  } catch (error) {
    throw new OAuthError(`Could not reach ${url.host} to read the ${what}: ${(error as Error).message}`);
  }
  if (!response.ok) throw new OAuthError(`The ${what} at ${url.host}${url.pathname} answered HTTP ${response.status}.`);
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    throw new OAuthError(`The ${what} at ${url.host}${url.pathname} is not valid JSON.`);
  }
}

/**
 * Finds the authorization server of `<baseUrl>/<pkg>`, the way MCP clients do (RFC 9728 then RFC 8414):
 * the 401 of the package points to the protected-resource metadata, which names the issuer, whose metadata
 * lists the endpoints. Nothing is hardcoded: the server decides where the sign-in lives.
 */
export async function discoverEndpoints(baseUrl: string, pkg: string, fetchImpl: typeof fetch = fetch): Promise<OAuthEndpoints> {
  if (!PACKAGE_NAME.test(pkg)) throw new OAuthError(`Invalid package name: ${JSON.stringify(pkg)}`);
  const resource = new URL(`${baseUrl.replace(/\/+$/, "")}/${pkg}`);
  requireSecure(resource.href, "server address");
  const local = LOOPBACK.includes(resource.hostname); // http on localhost only when the server itself is local
  let metadataUrl = new URL(`/.well-known/oauth-protected-resource${resource.pathname}`, resource);
  try {
    const probe = await fetchImpl(resource, guarded({ headers: { Accept: "application/json" } }));
    if (probe.status === 404) throw new OAuthError(`Unknown package ${JSON.stringify(pkg)}: ${resource.host} has no package with that name.`);
    const hint = /resource_metadata="([^"]+)"/.exec(probe.headers.get("www-authenticate") ?? "")?.[1];
    if (hint) {
      metadataUrl = requireSecure(hint, "resource metadata address", local);
      if (metadataUrl.origin !== resource.origin) throw new OAuthError(`The resource metadata of ${resource.host} points to another server (${metadataUrl.host}).`);
    }
    await probe.body?.cancel().catch(() => undefined);
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    // the well-known address below is the standard fallback
  }
  const resourceMetadata = await getJson(fetchImpl, metadataUrl, "protected-resource metadata");
  let declared: URL | undefined;
  try {
    declared = new URL(String(resourceMetadata.resource));
  } catch {
    declared = undefined;
  }
  if (!declared || declared.origin !== resource.origin) {
    throw new OAuthError(`The protected-resource metadata is not for ${resource.host}.`);
  }
  const servers = resourceMetadata.authorization_servers;
  const issuerRaw = Array.isArray(servers) ? servers[0] : undefined;
  if (typeof issuerRaw !== "string") throw new OAuthError(`${resource.host} does not name an authorization server.`);
  const issuer = requireSecure(issuerRaw, "issuer", local);
  // A Lab019 server (lab019.ai) is signed in at a Lab019 server: a poisoned configuration cannot send the login elsewhere.
  const inLab019 = (host: string) => host === "lab019.ai" || host.endsWith(".lab019.ai");
  if (inLab019(resource.hostname) && !inLab019(issuer.hostname)) {
    throw new OAuthError(`The issuer ${issuer.host} is not a Lab019 server: refusing to sign in there.`);
  }
  const path = issuer.pathname.replace(/\/+$/, "");
  let meta: Record<string, unknown>;
  try {
    meta = await getJson(fetchImpl, new URL(`/.well-known/oauth-authorization-server${path}`, issuer), "authorization server metadata");
  } catch {
    meta = await getJson(fetchImpl, new URL(`${issuer.href.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`), "authorization server metadata");
  }
  // RFC 8414 §3.3: the metadata must name the issuer it was fetched for (defense against mix-up)
  if (typeof meta.issuer !== "string" || meta.issuer.replace(/\/+$/, "") !== issuer.href.replace(/\/+$/, "")) {
    throw new OAuthError("The authorization server metadata does not name the issuer it was found for.");
  }
  const endpoint = (key: string): string => {
    const value = meta[key];
    if (typeof value !== "string") throw new OAuthError(`The authorization server does not advertise ${key}.`);
    const url = requireSecure(value, key, local);
    if (url.origin !== issuer.origin) throw new OAuthError(`The ${key} is not on the issuer's server (${issuer.host}).`);
    return url.href;
  };
  return {
    issuer: issuer.href.replace(/\/+$/, ""),
    authorization_endpoint: endpoint("authorization_endpoint"),
    token_endpoint: endpoint("token_endpoint"),
    registration_endpoint: endpoint("registration_endpoint"),
  };
}

/** Registers a public client (no secret) for this login's redirect address. Returns its `client_id`. */
export async function registerClient(endpoints: OAuthEndpoints, redirectUri: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(
      endpoints.registration_endpoint,
      guarded({
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_name: "lab019-mcp (local bridge)",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      }),
    );
  } catch (error) {
    throw new OAuthError(`Could not register the sign-in client: ${(error as Error).message}`);
  }
  const body = (await response.json().catch(() => ({}))) as { client_id?: unknown };
  if (!response.ok || typeof body.client_id !== "string") {
    throw new OAuthError(`The server refused to register the sign-in client (HTTP ${response.status}).`);
  }
  return body.client_id;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

/** PKCE with S256 (the server refuses any other method). */
export function newPkce(): Pkce {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function newState(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * The address the person opens to sign in and approve. No `scope` is sent: the server's default applies
 * (it removes `openid` anyway), and what the token may do is decided by the role in the organization.
 */
export function buildAuthorizeUrl(endpoints: OAuthEndpoints, clientId: string, redirectUri: string, pkce: Pkce, state: string): string {
  const url = new URL(endpoints.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url.href;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
}

function toCredentials(
  body: TokenResponse,
  base: Pick<StoredCredentials, "client_id" | "token_endpoint" | "issuer">,
  previousRefresh?: string,
  now: () => number = Date.now,
): StoredCredentials {
  if (typeof body.access_token !== "string" || !body.access_token) throw new OAuthError("The server answered without an access token.");
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : undefined;
  return {
    access_token: body.access_token,
    refresh_token: typeof body.refresh_token === "string" ? body.refresh_token : previousRefresh,
    expires_at: expiresIn ? now() + expiresIn * 1000 : undefined,
    ...base,
  };
}

async function postToken(endpoint: string, form: Record<string, string>, fetchImpl: typeof fetch): Promise<{ ok: boolean; status: number; body: TokenResponse }> {
  let response: Response;
  try {
    response = await fetchImpl(
      endpoint,
      guarded({
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(form).toString(),
      }),
    );
  } catch (error) {
    throw new OAuthError(`Could not reach the sign-in server: ${(error as Error).message}`);
  }
  return { ok: response.ok, status: response.status, body: (await response.json().catch(() => ({}))) as TokenResponse };
}

/** Trades the authorization code for tokens (code and verifier go only to the token endpoint of the issuer). */
export async function exchangeCode(
  endpoints: OAuthEndpoints,
  clientId: string,
  redirectUri: string,
  code: string,
  verifier: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<StoredCredentials> {
  const result = await postToken(
    endpoints.token_endpoint,
    { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier },
    fetchImpl,
  );
  if (!result.ok) throw new OAuthError(`The server refused the sign-in code (HTTP ${result.status}${safeCode(result.body.error) ? `, ${safeCode(result.body.error)}` : ""}).`);
  return toCredentials(result.body, { client_id: clientId, token_endpoint: endpoints.token_endpoint, issuer: endpoints.issuer }, undefined, now);
}

/** The refresh was refused for good (revoked or already used): the person has to sign in again. */
export class RefreshRejectedError extends OAuthError {
  constructor(status: number) {
    super(`The server refused to renew the session (HTTP ${status}): run \`npx lab019-mcp login\` again.`);
    this.name = "RefreshRejectedError";
  }
}

/** Renews the session with the refresh token. The server rotates it: the new one replaces the old. */
export async function refreshTokens(
  credentials: StoredCredentials,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<StoredCredentials> {
  if (!credentials.refresh_token) throw new RefreshRejectedError(0);
  const tokenUrl = requireSecure(credentials.token_endpoint, "token endpoint");
  if (credentials.issuer && tokenUrl.origin !== new URL(credentials.issuer).origin) {
    throw new OAuthError("The saved token endpoint is not on the issuer's server: sign in again.");
  }
  const result = await postToken(
    credentials.token_endpoint,
    { grant_type: "refresh_token", refresh_token: credentials.refresh_token, client_id: credentials.client_id },
    fetchImpl,
  );
  // 429 and 408 are the server being busy, not a refusal: the session may still be good
  if (result.status >= 400 && result.status < 500 && result.status !== 429 && result.status !== 408) {
    throw new RefreshRejectedError(result.status);
  }
  if (!result.ok) throw new OAuthError(`The sign-in server could not renew the session (HTTP ${result.status}); try again.`);
  const { client_id, token_endpoint, issuer } = credentials; // not the whole object: the old tokens must not come along
  return toCredentials(result.body, { client_id, token_endpoint, issuer }, credentials.refresh_token, now);
}
