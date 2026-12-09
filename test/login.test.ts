import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileStore } from "../src/credentials.js";
import { runCommand } from "../src/commands.js";
import { codeFromPasted, login } from "../src/login.js";
import { discoverEndpoints } from "../src/oauth.js";
import type { ClientCache, RegisteredClient } from "../src/credentials.js";
import { startFakeOAuth, type FakeOAuth } from "./oauth-helpers.js";

let oauth: FakeOAuth;
let dir: string;
let store: FileStore;
beforeEach(async () => {
  oauth = await startFakeOAuth();
  dir = await mkdtemp(join(tmpdir(), "lab019-login-"));
  store = new FileStore(join(dir, "credentials.json"));
});
afterEach(async () => oauth.close());

/** The "browser": opens the address the way a person would (the fake approves at once and redirects to localhost). */
const browser = async (url: string) => {
  const page = await fetch(url);
  await page.arrayBuffer();
};

describe("login", () => {
  // Criterion 1: the .mcpb (the same command) signs in. Fatia: the login by browser with PKCE on the same server.
  it("signs in with PKCE S256 and no openid, finds the server by discovery, keeps the session and shows it in status/logout", async () => {
    const messages: string[] = [];
    const result = await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: browser, out: (m) => messages.push(m) });
    const host = new URL(oauth.baseUrl).host;
    const saved = await store.load(host);
    expect(saved?.access_token).toBe(oauth.lastAccessToken());
    expect(saved?.refresh_token).toMatch(/^rt-/);
    expect(saved?.token_endpoint).toBe(`${oauth.issuer}/oauth/token`);
    expect(saved?.expires_at).toBeGreaterThan(Date.now());
    expect(result.kind).toBe("file");
    // the public client registered the loopback address and asked for no secret
    expect(oauth.seen.registrations[0]).toMatchObject({ token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] });
    expect((oauth.seen.registrations[0]?.redirect_uris as string[])[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const query = oauth.seen.authorizeQueries[0] as URLSearchParams;
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(query.get("scope")).toBeNull(); // no scope: the server default applies, openid is never asked
    // the verifier went only to the token endpoint, and neither it nor the tokens were printed
    expect(oauth.seen.tokenForms[0]?.get("code_verifier")).toMatch(/^[\w-]{40,}$/);
    const printed = messages.join("\n");
    expect(printed).not.toContain(saved?.access_token as string);
    expect(printed).not.toContain(oauth.seen.tokenForms[0]?.get("code_verifier") as string);

    // `status` says where and until when, never the token; `logout` deletes it
    const out: string[] = [];
    const ctx = { baseUrl: oauth.baseUrl, store, out: (m: string) => out.push(m), env: {} as NodeJS.ProcessEnv };
    expect(await runCommand("status", [], ctx)).toBe(0);
    expect(out.at(-1)).toMatch(/access token valid for \d+ more minutes; renewable/);
    expect(out.join("\n")).not.toContain(oauth.lastAccessToken());
    expect(await runCommand("logout", [], ctx)).toBe(0);
    expect(await store.load(host)).toBeUndefined();
    expect(await runCommand("status", [], ctx)).toBe(1);
  });

  // Criterion 3: OAuth + PKCE with return on localhost; and for a terminal with no browser (the server has no RFC 8628,
  // so the address is opened elsewhere and the address the browser ends on is pasted back).
  it("signs in without a browser by pasted address or code, and refuses forged, refused, abandoned and insecure sign-ins", async () => {
    // paste-back: the whole address, or only the code
    for (const bare of [false, true]) {
      const messages: string[] = [];
      const readLine = async () => {
        const authorize = messages.join("\n").match(/(http\S+\/oauth\/authorize\?\S+)/)?.[1] as string;
        const location = (await fetch(authorize, { redirect: "manual" })).headers.get("location") as string; // the other device's browser
        return bare ? (new URL(location).searchParams.get("code") as string) : location;
      };
      await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, noBrowser: true, readLine, out: (m) => messages.push(m) });
      expect((await store.load(new URL(oauth.baseUrl).host))?.access_token).toBe(oauth.lastAccessToken());
      expect(messages.join("\n")).toContain("http://127.0.0.1:53682/callback");
    }
    expect(oauth.seen.registrations.map((r) => (r.redirect_uris as string[])[0])).toEqual(Array(2).fill("http://127.0.0.1:53682/callback"));

    // the registered client is reused: two logins in a row register once; a client the server forgot is registered again
    const free = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    const memory = new Map<string, RegisteredClient>();
    const clients: ClientCache = {
      load: async (issuer) => memory.get(issuer),
      save: async (issuer, client) => void memory.set(issuer, client),
      forget: async (issuer) => void memory.delete(issuer),
    };
    const registered = oauth.seen.registrations.length;
    const again = () => login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: browser, out: () => undefined, clients, callbackPort: free });
    await again();
    await again();
    expect(oauth.seen.registrations.length).toBe(registered + 1); // one registration for two logins
    expect((oauth.seen.registrations.at(-1)?.redirect_uris as string[])[0]).toBe(`http://127.0.0.1:${free}/callback`);
    memory.set(oauth.issuer, { client_id: "client-the-server-forgot", redirect_uri: `http://127.0.0.1:${free}/callback` });
    await again(); // the server answers 400 for it: forgotten, registered anew, and the login still works
    expect(oauth.seen.registrations.length).toBe(registered + 2);
    expect(memory.get(oauth.issuer)?.client_id).not.toBe("client-the-server-forgot");

    // pasted text that is not this sign-in's answer
    expect(() => codeFromPasted("http://127.0.0.1:53682/callback?code=c&state=other", "mine")).toThrow(/state mismatch/);
    expect(() => codeFromPasted("http://127.0.0.1:53682/callback?error=access_denied&state=mine", "mine")).toThrow(/refused: access_denied/);
    expect(() => codeFromPasted("http://127.0.0.1:53682/callback?state=mine", "mine")).toThrow(/no code/);
    expect(() => codeFromPasted("   ", "mine")).toThrow(/Nothing was pasted/);

    // a stray request to the loopback callback does not end the real sign-in; a refusal and silence end it with a clear message
    const stray = async (url: string) => {
      const redirect = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
      const bad = new URL(redirect.href);
      bad.searchParams.set("state", "forged");
      expect((await fetch(bad)).status).toBe(400);
      await (await fetch(redirect)).arrayBuffer();
    };
    await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: stray, out: () => undefined });
    const refuse = async (url: string) => {
      const redirect = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
      redirect.searchParams.delete("code");
      redirect.searchParams.set("error", "access_denied");
      await (await fetch(redirect)).arrayBuffer();
    };
    await expect(login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: refuse, out: () => undefined })).rejects.toThrow(/refused: access_denied/);
    await expect(login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: () => undefined, out: () => undefined, timeoutMs: 150 })).rejects.toThrow(/Timed out waiting/);

    // discovery: a poisoned or hostile server cannot take the sign-in elsewhere
    const discover = (base: string, issuer: string, edit: (m: Record<string, unknown>) => void = () => undefined, resourceUrl?: string): Promise<unknown> => {
      const meta: Record<string, unknown> = { issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, registration_endpoint: `${issuer}/r` };
      edit(meta);
      const fake: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("oauth-protected-resource")) {
          return new Response(JSON.stringify({ resource: resourceUrl ?? `${base}/campaigns`, authorization_servers: [issuer] }), { status: 200 });
        }
        if (url.includes("oauth-authorization-server")) return new Response(JSON.stringify(meta), { status: 200 });
        return new Response(null, { status: 401 });
      };
      return discoverEndpoints(base, "campaigns", fake);
    };
    const lab019 = "https://mcp.lab019.ai";
    const good = "https://app.lab019.ai/auth/v1";
    await expect(discover(lab019, "http://app.lab019.ai/auth/v1")).rejects.toThrow(/https/);
    await expect(discover("https://mcp.example.org", "http://localhost:9/auth/v1")).rejects.toThrow(/https/); // http loopback only for a local server
    await expect(discover(lab019, "https://evil.example/auth/v1")).rejects.toThrow(/not a Lab019 server/);
    await expect(discover(lab019, good, (m) => (m.issuer = "https://evil.example/auth/v1"))).rejects.toThrow(/issuer/);
    await expect(discover(lab019, good, (m) => delete m.issuer)).rejects.toThrow(/issuer/);
    await expect(discover(lab019, good, (m) => (m.token_endpoint = "https://evil.example/t"))).rejects.toThrow(/not on the issuer's server/);
    await expect(discover(lab019, good, () => undefined, "https://evil.example/campaigns")).rejects.toThrow(/is not for/);
    await expect(discover(lab019, good, () => undefined, `${lab019}/campaigns`)).resolves.toMatchObject({ issuer: good });
    await expect(discover("http://127.0.0.1:9", "http://127.0.0.1:9/auth/v1")).resolves.toMatchObject({ issuer: "http://127.0.0.1:9/auth/v1" });
  });
});
