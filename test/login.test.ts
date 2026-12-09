import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileStore } from "../src/credentials.js";
import { runCommand } from "../src/commands.js";
import { codeFromPasted, login } from "../src/login.js";
import { discoverEndpoints, OAuthError } from "../src/oauth.js";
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

describe("login by browser (OAuth 2.1 + PKCE)", () => {
  // Criterion: login by OAuth with PKCE on the same authorization server as the connector.
  it("signs in with PKCE S256 and no openid, finds the server by discovery and keeps the session", async () => {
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
    expect(printed).toContain("/auth/v1/oauth/authorize?");
  });

  it("a stray request to the callback does not end the sign-in, and a refused sign-in says so", async () => {
    const stray = async (url: string) => {
      const redirect = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
      const bad = new URL(redirect.href);
      bad.searchParams.set("state", "forged");
      expect((await fetch(bad)).status).toBe(400); // wrong state: refused, the real one is still waiting
      await (await fetch(redirect)).arrayBuffer();
    };
    await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: stray, out: () => undefined });
    expect(await store.load(new URL(oauth.baseUrl).host)).toBeDefined();

    const refuse = async (url: string) => {
      const redirect = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
      redirect.searchParams.delete("code");
      redirect.searchParams.set("error", "access_denied");
      await (await fetch(redirect)).arrayBuffer();
    };
    await expect(login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: refuse, out: () => undefined })).rejects.toThrow(/refused: access_denied/);
  });

  it("gives up with a clear message when nobody approves in time", async () => {
    await expect(
      login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: () => undefined, out: () => undefined, timeoutMs: 150 }),
    ).rejects.toThrow(/Timed out waiting for the sign-in/);
  });
});

describe("login without a browser (terminal only)", () => {
  // Criterion: a terminal without a browser can sign in. The server (GoTrue v2.189) has no RFC 8628 device
  // flow, so the address is opened on any device and the address the browser ends on is pasted back.
  it("prints the address, takes the pasted address (or only the code) and signs in", async () => {
    for (const bare of [false, true]) {
      const messages: string[] = [];
      const readLine = async () => {
        const authorize = messages.join("\n").match(/(http\S+\/oauth\/authorize\?\S+)/)?.[1] as string;
        const location = (await fetch(authorize, { redirect: "manual" })).headers.get("location") as string; // what the other device's browser ends on
        return bare ? (new URL(location).searchParams.get("code") as string) : location;
      };
      await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, noBrowser: true, readLine, out: (m) => messages.push(m) });
      expect((await store.load(new URL(oauth.baseUrl).host))?.access_token).toBe(oauth.lastAccessToken());
      expect(messages.join("\n")).toContain("http://127.0.0.1:53682/callback");
    }
    // no loopback listener in this mode: the registered address is the fixed one
    expect(oauth.seen.registrations.map((r) => (r.redirect_uris as string[])[0])).toEqual(Array(2).fill("http://127.0.0.1:53682/callback"));
  });

  it("refuses a pasted address of another sign-in, a refusal and an empty paste", () => {
    expect(() => codeFromPasted("http://127.0.0.1:53682/callback?code=c&state=other", "mine")).toThrow(/state mismatch/);
    expect(() => codeFromPasted("http://127.0.0.1:53682/callback?error=access_denied&state=mine", "mine")).toThrow(/refused: access_denied/);
    expect(() => codeFromPasted("http://127.0.0.1:53682/callback?state=mine", "mine")).toThrow(/no code/);
    expect(() => codeFromPasted("   ", "mine")).toThrow(/Nothing was pasted/);
    expect(codeFromPasted("http://127.0.0.1:53682/callback?code=abc&state=mine", "mine")).toBe("abc");
  });
});

describe("discovery", () => {
  it("does not trust a sign-in server on plain http outside localhost", async () => {
    const fake: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth-protected-resource")) {
        return new Response(JSON.stringify({ authorization_servers: ["http://evil.example/auth/v1"] }), { status: 200 });
      }
      return new Response(null, { status: 401 });
    };
    await expect(discoverEndpoints("https://mcp.lab019.ai", "campaigns", fake)).rejects.toThrow(OAuthError);
    await expect(discoverEndpoints("https://mcp.lab019.ai", "campaigns", fake)).rejects.toThrow(/https/);
  });
});

describe("login commands", () => {
  it("`login`, `status` and `logout` work from the command line and never print the token", async () => {
    const out: string[] = [];
    const ctx = { baseUrl: oauth.baseUrl, store, out: (m: string) => out.push(m), openBrowser: browser, env: {} as NodeJS.ProcessEnv };
    expect(await runCommand("status", [], ctx)).toBe(1); // no session yet
    expect(out.at(-1)).toMatch(/No saved session.*login/);
    expect(await runCommand("login", ["campaigns"], ctx)).toBe(0);
    expect(out.join("\n")).toMatch(/Session saved in the file .*credentials\.json/);
    expect(out.join("\n")).toMatch(/plain file/); // the fallback is declared, not silent
    expect(await runCommand("status", [], ctx)).toBe(0);
    expect(out.at(-1)).toMatch(/access token valid for \d+ more minutes; renewable/);
    expect(out.join("\n")).not.toContain(oauth.lastAccessToken());
    expect(await runCommand("logout", [], ctx)).toBe(0);
    expect(await store.load(new URL(oauth.baseUrl).host)).toBeUndefined();
    expect(await runCommand("status", [], ctx)).toBe(1);
  });

  it("the session file is readable only by the user", async () => {
    await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: browser, out: () => undefined });
    const path = join(dir, "credentials.json");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))[new URL(oauth.baseUrl).host].client_id).toMatch(/^client-/);
  });
});
