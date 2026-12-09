import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { combineTokenProviders, envTokenProvider, storedTokenProvider } from "../src/auth.js";
import { DefaultStore, FileStore, StoreUnreadableError, type StoredCredentials } from "../src/credentials.js";
import { login } from "../src/login.js";
import { authedFetch } from "../src/remote.js";
import { startFakeEdge, type FakeEdge } from "./helpers.js";
import { startFakeOAuth, type FakeOAuth } from "./oauth-helpers.js";

let oauth: FakeOAuth;
let dir: string;
let store: FileStore;
beforeEach(async () => {
  oauth = await startFakeOAuth();
  dir = await mkdtemp(join(tmpdir(), "lab019-session-"));
  store = new FileStore(join(dir, "credentials.json"));
});
afterEach(async () => oauth.close());

const HOST = "mcp.lab019.ai";
const QUIET = { retryDelayMs: 0, warn: () => undefined };
const browser = async (url: string) => void (await (await fetch(url)).arrayBuffer());

async function signedIn(): Promise<string> {
  await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: browser, out: () => undefined });
  return new URL(oauth.baseUrl).host;
}

describe("the saved session", () => {
  // Criterion 2: revoking on the platform cuts the bridge on the next call (also for the session of `login`). Around it,
  // the renewal that keeps a good session alive: before it expires, after a 401, and when another process renewed first.
  it("renews the session, picks up another process's pair, and ends in a plain 401 once the platform revokes it", async () => {
    oauth.expiresIn = 30; // inside the 60 s margin: the very first call renews
    const host = await signedIn();
    const first = (await store.load(host)) as StoredCredentials;
    oauth.expiresIn = 3600;
    const provider = storedTokenProvider({ store, host, ...QUIET });
    const token = await provider.getToken();
    expect(token).toBe(oauth.lastAccessToken());
    expect(token).not.toBe(first.access_token);
    const saved = (await store.load(host)) as StoredCredentials;
    expect(saved.access_token).toBe(token);
    expect(saved.refresh_token).not.toBe(first.refresh_token); // rotated and saved at once
    const calls = oauth.seen.tokenForms.length;
    expect(await provider.getToken()).toBe(token); // valid: no new renewal
    expect(oauth.seen.tokenForms.length).toBe(calls);

    // after a 401 it renews once and repeats the call once
    const before = ((await store.load(host)) as StoredCredentials).access_token;
    const seenTokens: string[] = [];
    const inner: typeof fetch = async (_input, init) => {
      const bearer = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
      seenTokens.push(bearer);
      return new Response(null, { status: bearer === before ? 401 : 200 });
    };
    expect((await authedFetch(storedTokenProvider({ store, host, ...QUIET }), inner)("https://x.invalid/campaigns")).status).toBe(200);
    expect(seenTokens).toEqual([before, oauth.lastAccessToken()]);

    // another bridge process renewed first: the refresh token here is spent, its new pair is in the store
    const stale = storedTokenProvider({ store, host, ...QUIET });
    await stale.getToken();
    await store.save(host, { ...((await store.load(host)) as StoredCredentials), access_token: "at-from-other-process", refresh_token: "rt-from-other-process" });
    oauth.validRefreshTokens.clear();
    expect(await stale.refresh?.()).toBe(true);
    expect(await stale.getToken()).toBe("at-from-other-process");

    // the platform revokes the connection (refresh refused): the caller gets the 401, one call, no endless renewal
    await store.save(host, { ...((await store.load(host)) as StoredCredentials), access_token: "at-dead", refresh_token: "rt-dead" });
    let revokedCalls = 0;
    const dead: typeof fetch = async () => {
      revokedCalls += 1;
      return new Response(null, { status: 401 });
    };
    expect((await authedFetch(storedTokenProvider({ store, host, ...QUIET }), dead)("https://x.invalid/campaigns")).status).toBe(401);
    expect(revokedCalls).toBe(1);
    expect(oauth.seen.tokenForms.at(-1)?.get("refresh_token")).toBe("rt-dead"); // it did try to renew, and was refused

    // the server busy (429) is not a revocation: the session is kept, and the server is not hammered on every call
    await store.save(host, { ...((await store.load(host)) as StoredCredentials), access_token: "at-old", refresh_token: "rt-live", expires_at: Date.now() + 1000 });
    let busy = 0;
    const tooBusy: typeof fetch = async () => {
      busy += 1;
      return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 });
    };
    const patient = storedTokenProvider({ store, host, fetchImpl: tooBusy, ...QUIET });
    expect(await patient.getToken()).toBe("at-old"); // still the old token; the server answers for it
    expect(await patient.refresh?.()).toBe(false);
    expect(busy).toBe(1); // the second call within the cooldown does not ask again
    expect(((await store.load(host)) as StoredCredentials).refresh_token).toBe("rt-live");

    // the renewed pair could not be written: it is kept in memory (the old refresh token is spent) and the next renewal uses it
    const failing = new Proxy(store, {
      get: (target, key) => (key === "save" ? async () => Promise.reject(new Error("disk full")) : Reflect.get(target, key, target)),
    });
    const freshHost = await signedIn(); // a new login: a refresh token the server still honors
    await store.save(freshHost, { ...((await store.load(freshHost)) as StoredCredentials), access_token: "at-exp", expires_at: Date.now() + 1000 });
    const warnings: string[] = [];
    const unlucky = storedTokenProvider({ store: failing, host, retryDelayMs: 0, warn: (m) => warnings.push(m) });
    const viaMemory = await unlucky.getToken();
    expect(viaMemory).toBe(oauth.lastAccessToken());
    expect(warnings.join(" ")).toMatch(/could not save the renewed session \(disk full\)/);
    expect(await unlucky.getToken()).toBe(viaMemory);

    // a logout made while the bridge runs is honored: a renewal does not bring the login back
    const running = storedTokenProvider({ store, host, ...QUIET });
    await running.getToken();
    await store.clear(host);
    expect(await running.refresh?.()).toBe(false);
    expect(await store.load(host)).toBeUndefined();

    // the same logout, made while the server is still answering the renewal: the save must not bring the login back
    const host3 = await signedIn();
    const racing = storedTokenProvider({
      store,
      host: host3,
      ...QUIET,
      fetchImpl: async (input, init) => {
        await store.clear(host3);
        return fetch(input, init);
      },
    });
    await racing.getToken();
    expect(await racing.refresh?.()).toBe(false);
    expect(await store.load(host3)).toBeUndefined();
    expect(await racing.getToken()).toBeUndefined();

    // a keychain that cannot be read is not a logout: the pair held in memory is kept
    const host4 = await signedIn();
    let locked = false;
    const lockable = new Proxy(store, {
      get: (target, key) =>
        key === "load" ? async (h: string) => (locked ? Promise.reject(new StoreUnreadableError("locked")) : target.load(h)) : Reflect.get(target, key, target),
    });
    const keeper = storedTokenProvider({ store: lockable, host: host4, ...QUIET });
    await keeper.getToken();
    locked = true;
    expect(await keeper.refresh?.()).toBe(true);
    expect(await keeper.getToken()).toBe(oauth.lastAccessToken());

    // a refresh token the server no longer honors is tried once, not on every call
    locked = false;
    await store.save(host4, { ...((await store.load(host4)) as StoredCredentials), access_token: "at-gone", refresh_token: "rt-gone", expires_at: Date.now() + 1000 });
    const hopeless = storedTokenProvider({ store, host: host4, ...QUIET });
    expect(await hopeless.refresh?.()).toBe(false);
    const posts = oauth.seen.tokenForms.length;
    expect(await hopeless.refresh?.()).toBe(false);
    await hopeless.getToken();
    expect(oauth.seen.tokenForms.length).toBe(posts);
  });

  // Criterion 3: token in the system keychain, the file only as a declared fallback, LAB019_TOKEN as the alternative.
  it("keeps the session in the keychain, falls back to a declared 0600 file, and LAB019_TOKEN wins", async () => {
    const credentials: StoredCredentials = {
      access_token: "at",
      refresh_token: "rt",
      client_id: "c",
      token_endpoint: "https://app.lab019.ai/auth/v1/oauth/token",
      issuer: "https://app.lab019.ai/auth/v1",
    };
    const secrets = new Map<string, string>();
    class Entry {
      constructor(
        private readonly service: string,
        private readonly account: string,
      ) {}
      setPassword(value: string) {
        secrets.set(`${this.service}/${this.account}`, value);
      }
      getPassword() {
        return secrets.get(`${this.service}/${this.account}`) ?? null;
      }
      deletePassword() {
        return secrets.delete(`${this.service}/${this.account}`);
      }
    }
    // keychain: used, no copy left in a file, logout deletes it
    const file = new FileStore(join(dir, "credentials.json"));
    const keychain = new DefaultStore(file, {}, async () => ({ Entry }));
    await file.save(HOST, { ...credentials, access_token: "stale-file-copy" });
    expect(await keychain.save(HOST, credentials)).toEqual({ kind: "keychain", location: "system keychain" });
    expect(JSON.parse(secrets.get(`lab019-mcp/${HOST}`) as string).access_token).toBe("at");
    expect(await file.load(HOST)).toBeUndefined();
    await keychain.clear(HOST);
    expect(await keychain.load(HOST)).toBeUndefined();

    // fallback is declared: no keychain, a keychain that refuses, and LAB019_CREDENTIALS=file
    const refusing = {
      Entry: class {
        setPassword() {
          throw new Error("locked");
        }
        getPassword() {
          return null;
        }
        deletePassword() {
          return false;
        }
      },
    };
    const cases: [string, ConstructorParameters<typeof DefaultStore>[1], ConstructorParameters<typeof DefaultStore>[2], RegExp][] = [
      ["none.json", {}, async () => undefined, /keychain is not available here; saved in a file/],
      ["refuse.json", {}, async () => refusing, /refused to store the session/],
      ["forced.json", { LAB019_CREDENTIALS: "file" }, async () => ({ Entry }), /LAB019_CREDENTIALS=file: saved in a file/],
    ];
    for (const [name, env, loader, note] of cases) {
      const path = join(dir, "nested", name);
      const fallback = await new DefaultStore(new FileStore(path), env, loader).save(HOST, credentials);
      expect(fallback.kind).toBe("file");
      expect(fallback.note).toMatch(note);
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(path, "utf8"))[HOST].access_token).toBe("at"); // one entry per server host
    }
    const one = new FileStore(join(dir, "hosts.json"));
    await one.save("a.example", credentials);
    await one.save("b.example", credentials);
    await one.clear("a.example");
    expect(await one.load("a.example")).toBeUndefined();
    expect(await one.load("b.example")).toBeDefined();

    // a keychain that refuses the new session must not leave the old one behind to shadow it
    const staleSecrets = new Map<string, string>([[`lab019-mcp/${HOST}`, JSON.stringify({ ...credentials, access_token: "stale-in-keychain" })]]);
    class StaleEntry {
      constructor(
        private readonly service: string,
        private readonly account: string,
      ) {}
      setPassword() {
        throw new Error("too big");
      }
      getPassword() {
        return staleSecrets.get(`${this.service}/${this.account}`) ?? null;
      }
      deletePassword() {
        return staleSecrets.delete(`${this.service}/${this.account}`);
      }
    }
    const shadow = new DefaultStore(new FileStore(join(dir, "shadow.json")), {}, async () => ({ Entry: StaleEntry }));
    await shadow.save(HOST, credentials);
    expect(staleSecrets.size).toBe(0);
    expect((await shadow.load(HOST))?.access_token).toBe("at");

    // LAB019_TOKEN wins over the saved session; with neither, the error says how to sign in
    const host = await signedIn();
    const stored = storedTokenProvider({ store, host, ...QUIET });
    expect(await combineTokenProviders(envTokenProvider({ LAB019_TOKEN: "personal" }), stored).getToken()).toBe("personal");
    expect(await combineTokenProviders(envTokenProvider({}), stored).getToken()).toBe(oauth.lastAccessToken());
    // the .mcpb leaves an empty field as the literal placeholder: that is no token, the saved session is used
    expect(await combineTokenProviders(envTokenProvider({ LAB019_TOKEN: "${user_config.token}" }), stored).getToken()).toBe(oauth.lastAccessToken());
    const empty = combineTokenProviders(envTokenProvider({}), storedTokenProvider({ store: new FileStore(join(dir, "none.json")), host: HOST, ...QUIET }));
    await expect(authedFetch(empty, async () => new Response(null))("https://x.invalid/")).rejects.toThrow(/npx lab019-mcp login.*LAB019_TOKEN/);
  });
});

describe("the bridge with a saved session", () => {
  const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  let edge: FakeEdge;
  afterEach(async () => edge?.close());

  // Criterion: a stdio-only client signs in (by `login`) and lists the same tools as the remote; revoking cuts it.
  it("lists and calls with the session of `login`, renews it on a 401, and ends with a clear error once revoked", async () => {
    edge = await startFakeEdge();
    const host = await signedIn();
    const saved = (await store.load(host)) as StoredCredentials;
    edge.validTokens.add(saved.access_token);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", CLI, "campaigns"],
      // no LAB019_TOKEN: the session comes from the file store that `login` wrote
      env: { PATH: process.env.PATH ?? "", LAB019_MCP_URL: edge.url, LAB019_CREDENTIALS: "file", LAB019_CONFIG_DIR: dir, HOME: dir },
      stderr: "pipe",
    });
    // the credentials were saved under the fake OAuth host; the bridge reads them under the edge's host
    await store.save(new URL(edge.url).host, saved);
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("ping");
    expect(edge.seen.authorization.at(-1)).toBe(`Bearer ${saved.access_token}`);

    // the access token stops being valid, the refresh still works: the next call renews and goes through
    edge.validTokens.delete(saved.access_token);
    oauth.onIssue = (token) => edge.validTokens.add(token); // the edge accepts whatever the sign-in server issues next
    expect((await client.callTool({ name: "ping", arguments: { text: "x" } })).content).toEqual([{ type: "text", text: "pong:x" }]);
    expect(oauth.seen.tokenForms.at(-1)?.get("grant_type")).toBe("refresh_token");

    // the platform revokes the connection: access token and refresh token stop working
    edge.validTokens.clear();
    oauth.validRefreshTokens.clear();
    await expect(client.callTool({ name: "ping", arguments: { text: "y" } })).rejects.toThrow(/npx lab019-mcp login/);
    await client.close();
  }, 60_000);
});
