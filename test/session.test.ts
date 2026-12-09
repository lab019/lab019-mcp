import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { combineTokenProviders, envTokenProvider, MissingTokenError, storedTokenProvider } from "../src/auth.js";
import { DefaultStore, FileStore, type StoredCredentials } from "../src/credentials.js";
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
const browser = async (url: string) => void (await (await fetch(url)).arrayBuffer());

async function signedIn(): Promise<string> {
  await login({ baseUrl: oauth.baseUrl, pkg: "campaigns", store, openBrowser: browser, out: () => undefined });
  return new URL(oauth.baseUrl).host;
}

describe("the saved session", () => {
  // Criterion: the session is renewed shortly before it expires, without asking the person to sign in again.
  it("renews the access token before it expires, rotates the refresh token and saves the new pair", async () => {
    oauth.expiresIn = 30; // inside the 60 s margin: the very first call renews
    const host = await signedIn();
    const first = (await store.load(host)) as StoredCredentials;
    const provider = storedTokenProvider({ store, host, now: () => Date.now() });
    oauth.expiresIn = 3600;
    const token = await provider.getToken();
    expect(token).toBe(oauth.lastAccessToken());
    expect(token).not.toBe(first.access_token);
    const saved = (await store.load(host)) as StoredCredentials;
    expect(saved.access_token).toBe(token);
    expect(saved.refresh_token).not.toBe(first.refresh_token);
    expect(oauth.seen.tokenForms.at(-1)?.get("grant_type")).toBe("refresh_token");
    // while it is valid, no new renewal
    const calls = oauth.seen.tokenForms.length;
    expect(await provider.getToken()).toBe(token);
    expect(oauth.seen.tokenForms.length).toBe(calls);
  });

  it("after a 401 it renews once and repeats the call once", async () => {
    const host = await signedIn();
    const original = ((await store.load(host)) as StoredCredentials).access_token;
    const seenTokens: string[] = [];
    const inner: typeof fetch = async (_input, init) => {
      const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
      seenTokens.push(token);
      return new Response(null, { status: token === original ? 401 : 200 });
    };
    const fetchWithSession = authedFetch(storedTokenProvider({ store, host }), inner);
    expect((await fetchWithSession("https://x.invalid/campaigns")).status).toBe(200);
    expect(seenTokens).toEqual([original, oauth.lastAccessToken()]);
  });

  // Criterion: revoking on the platform cuts the bridge on the next call (also for the OAuth session).
  it("a revoked session (refresh refused) ends in 401 for the caller, not in an endless renewal", async () => {
    const host = await signedIn();
    oauth.validRefreshTokens.clear(); // the platform revoked the connection
    let calls = 0;
    const inner: typeof fetch = async () => {
      calls += 1;
      return new Response(null, { status: 401 });
    };
    const response = await authedFetch(storedTokenProvider({ store, host }), inner)("https://x.invalid/campaigns");
    expect(response.status).toBe(401);
    expect(calls).toBe(1); // no retry with the same token
  });

  it("when another bridge process renewed first, it picks up that pair instead of failing", async () => {
    const host = await signedIn();
    const stale = (await store.load(host)) as StoredCredentials;
    const provider = storedTokenProvider({ store, host });
    await provider.getToken(); // loads the pair
    // the other process renews: the old refresh token is spent and a new pair is in the store
    await store.save(host, { ...stale, access_token: "at-from-other-process", refresh_token: "rt-from-other-process" });
    oauth.validRefreshTokens.clear();
    expect(await provider.refresh?.()).toBe(true);
    expect(await provider.getToken()).toBe("at-from-other-process");
  });

  it("LAB019_TOKEN wins over the saved session; with neither, the error says how to sign in", async () => {
    const host = await signedIn();
    const stored = storedTokenProvider({ store, host });
    expect(await combineTokenProviders(envTokenProvider({ LAB019_TOKEN: "personal" }), stored).getToken()).toBe("personal");
    expect(await combineTokenProviders(envTokenProvider({ LAB019_TOKEN: "personal" }), stored).refresh?.()).toBe(false);
    expect(await combineTokenProviders(envTokenProvider({}), stored).getToken()).toBe(oauth.lastAccessToken());
    const empty = combineTokenProviders(envTokenProvider({}), storedTokenProvider({ store: new FileStore(join(dir, "none.json")), host: HOST }));
    await expect(authedFetch(empty, async () => new Response(null))("https://x.invalid/")).rejects.toThrow(/npx lab019-mcp login.*LAB019_TOKEN/);
    expect(new MissingTokenError().message).toContain("lab019-mcp login");
  });
});

describe("where the session is kept", () => {
  // Criterion: token in the system keychain, the file only as a declared fallback.
  const credentials: StoredCredentials = {
    access_token: "at",
    refresh_token: "rt",
    client_id: "c",
    token_endpoint: "https://app.lab019.ai/auth/v1/oauth/token",
    issuer: "https://app.lab019.ai/auth/v1",
  };
  const fakeKeyring = () => {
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
    return { secrets, module: { Entry } };
  };

  it("uses the system keychain and leaves no copy in a file", async () => {
    const keyring = fakeKeyring();
    const file = new FileStore(join(dir, "credentials.json"));
    const defaultStore = new DefaultStore(file, {}, async () => keyring.module);
    await file.save(HOST, { ...credentials, access_token: "stale-file-copy" }); // an older login made before the keychain
    const saved = await defaultStore.save(HOST, credentials);
    expect(saved).toMatchObject({ kind: "keychain", location: "system keychain" });
    expect(saved.note).toBeUndefined();
    expect(JSON.parse(keyring.secrets.get(`lab019-mcp/${HOST}`) as string).access_token).toBe("at");
    expect(await file.load(HOST)).toBeUndefined(); // the stale copy is gone
    expect((await defaultStore.load(HOST))?.access_token).toBe("at");
    await defaultStore.clear(HOST);
    expect(await defaultStore.load(HOST)).toBeUndefined();
  });

  it("falls back to a file and says so when the keychain is missing or refuses; LAB019_CREDENTIALS=file forces the file", async () => {
    const noKeychain = new DefaultStore(new FileStore(join(dir, "a.json")), {}, async () => undefined);
    expect((await noKeychain.save(HOST, credentials)).note).toMatch(/keychain is not available here; saved in a file/);
    expect((await noKeychain.load(HOST))?.access_token).toBe("at");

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
    const refused = await new DefaultStore(new FileStore(join(dir, "b.json")), {}, async () => refusing).save(HOST, credentials);
    expect(refused).toMatchObject({ kind: "file" });
    expect(refused.note).toMatch(/refused the token \(locked\)/);

    const keyring = fakeKeyring();
    const forced = await new DefaultStore(new FileStore(join(dir, "c.json")), { LAB019_CREDENTIALS: "file" }, async () => keyring.module).save(HOST, credentials);
    expect(forced).toMatchObject({ kind: "file", note: "LAB019_CREDENTIALS=file: saved in a file" });
    expect(keyring.secrets.size).toBe(0);
  });

  it("the fallback file holds one entry per server, mode 0600, and logout removes only that server", async () => {
    const path = join(dir, "nested", "credentials.json");
    const file = new FileStore(path);
    await file.save("mcp.lab019.ai", credentials);
    await file.save("staging.example", { ...credentials, access_token: "other" });
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(await readFile(path, "utf8"))).sort()).toEqual(["mcp.lab019.ai", "staging.example"]);
    await file.clear("mcp.lab019.ai");
    expect(await file.load("mcp.lab019.ai")).toBeUndefined();
    expect((await file.load("staging.example"))?.access_token).toBe("other");
    await file.clear("staging.example");
    await expect(stat(path)).rejects.toThrow(); // the last one removes the file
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
    const renewedToken = "at-renewed-by-bridge";
    edge.validTokens.add(renewedToken);
    // the edge accepts whatever the fake OAuth issues next
    oauth.issued.length = 0;
    const originalAdd = edge.validTokens.add.bind(edge.validTokens);
    const watcher = setInterval(() => oauth.issued.forEach((t) => originalAdd(t)), 5);
    try {
      expect((await client.callTool({ name: "ping", arguments: { text: "x" } })).content).toEqual([{ type: "text", text: "pong:x" }]);
    } finally {
      clearInterval(watcher);
    }
    expect(oauth.seen.tokenForms.at(-1)?.get("grant_type")).toBe("refresh_token");

    // the platform revokes the connection: access token and refresh token stop working
    edge.validTokens.clear();
    oauth.validRefreshTokens.clear();
    await expect(client.callTool({ name: "ping", arguments: { text: "y" } })).rejects.toThrow(/login/);
    await client.close();
  }, 60_000);
});
