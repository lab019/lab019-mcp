import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** What `lab019-mcp login` stores. Never printed, never put in an error message. */
export interface StoredCredentials {
  access_token: string;
  refresh_token?: string;
  /** Epoch milliseconds when the access token expires (unknown: refresh only on a 401). */
  expires_at?: number;
  /** OAuth client registered at login: the refresh needs it. */
  client_id: string;
  token_endpoint: string;
  issuer: string;
}

export type StoreKind = "keychain" | "file";

export interface SaveResult {
  kind: StoreKind;
  location: string;
  /** Why it went to the fallback, when it did. */
  note?: string;
}

/** The place where the login is kept could not be read (a locked keychain, a file with no permission): not the same as "no login". */
export class StoreUnreadableError extends Error {}

export interface CredentialStore {
  /** Stored credentials for the server `host`, or `undefined` when there is no login. Throws StoreUnreadableError when it cannot tell. */
  load(host: string): Promise<StoredCredentials | undefined>;
  /** Saves and says WHERE it went (the keychain, or the declared fallback: a file). */
  save(host: string, credentials: StoredCredentials): Promise<SaveResult>;
  /** Removes the login from every place it may be. */
  clear(host: string): Promise<void>;
}

/**
 * The sign-in client the server registered for this program (public information, no secret). It is kept across logins
 * and logouts: registering a new client at every login would leave an orphan on the server each time.
 */
export interface RegisteredClient {
  client_id: string;
  redirect_uri: string;
}

export interface ClientCache {
  load(issuer: string): Promise<RegisteredClient | undefined>;
  save(issuer: string, client: RegisteredClient): Promise<void>;
  /** The server refused this client: forget it. */
  forget(issuer: string): Promise<void>;
}

/** A small JSON file next to the credentials. Any failure to read or write it only means "register again". */
export class FileClientCache implements ClientCache {
  constructor(private readonly path: string = join(configDir(), "client.json")) {}

  private async readAll(): Promise<Record<string, RegisteredClient>> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as Record<string, Partial<RegisteredClient>>;
      const out: Record<string, RegisteredClient> = {};
      for (const [issuer, value] of Object.entries(parsed)) {
        if (typeof value?.client_id === "string" && typeof value.redirect_uri === "string") {
          out[issuer] = { client_id: value.client_id, redirect_uri: value.redirect_uri };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private async writeAll(all: Record<string, RegisteredClient>): Promise<void> {
    try {
      const folder = dirname(this.path);
      const created = await mkdir(folder, { recursive: true, mode: 0o700 });
      if (created) await chmod(folder, 0o700).catch(() => undefined);
      const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(all, null, 2), { mode: 0o600, flag: "wx" });
        await rename(temporary, this.path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    } catch {
      // not being able to remember the client costs one more registration, never the login
    }
  }

  async load(issuer: string) {
    return (await this.readAll())[issuer];
  }

  async save(issuer: string, client: RegisteredClient) {
    const all = await this.readAll();
    all[issuer] = client;
    await this.writeAll(all);
  }

  async forget(issuer: string) {
    const all = await this.readAll();
    if (!(issuer in all)) return;
    delete all[issuer];
    await this.writeAll(all);
  }
}

const SERVICE = "lab019-mcp";

interface KeyringEntry {
  setPassword(password: string): void;
  getPassword(): string | null;
  deletePassword(): boolean;
}
type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry };

/** The system keychain through `@napi-rs/keyring` (optional dependency); `undefined` when it cannot be loaded. */
async function loadKeyring(): Promise<KeyringModule | undefined> {
  try {
    const name = "@napi-rs/keyring"; // by variable: the package is optional and must not be resolved at build time
    return (await import(name)) as KeyringModule;
  } catch {
    return undefined;
  }
}

/** Folder of the fallback file: `LAB019_CONFIG_DIR`, else the platform's config folder. */
export function configDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.LAB019_CONFIG_DIR?.trim()) return env.LAB019_CONFIG_DIR.trim();
  if (platform === "win32") return join(env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming"), "lab019-mcp");
  return join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "lab019-mcp");
}

function parse(raw: string | null | undefined): StoredCredentials | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<StoredCredentials>;
    if (typeof value.access_token === "string" && typeof value.client_id === "string") return value as StoredCredentials;
  } catch {
    // unreadable content counts as no login
  }
  return undefined;
}

/**
 * The declared fallback: a file with mode 0600 (folder 0700), one entry per server host. Used when the system
 * keychain is unavailable (headless Linux without Secret Service, a container) or `LAB019_CREDENTIALS=file`.
 * It is a plain file: whoever reads your files reads the token. The keychain is the preferred place.
 */
export class FileStore implements CredentialStore {
  constructor(private readonly path: string = join(configDir(), "credentials.json")) {}

  /** Absent file: empty. A file that exists but cannot be read is an error, never "empty" (a save would erase the other hosts). */
  private async readAll(): Promise<Record<string, StoredCredentials>> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(`the credentials file ${this.path} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error(`the credentials file ${this.path} is not valid JSON: fix or delete it`);
    }
    const out: Record<string, StoredCredentials> = {};
    for (const [host, value] of Object.entries(parsed)) {
      const credentials = parse(JSON.stringify(value));
      if (credentials) out[host] = credentials;
    }
    return out;
  }

  private async writeAll(all: Record<string, StoredCredentials>): Promise<void> {
    const folder = dirname(this.path);
    const created = await mkdir(folder, { recursive: true, mode: 0o700 });
    if (created) await chmod(folder, 0o700).catch(() => undefined); // only a folder made here: never change the mode of one that was already there
    const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, JSON.stringify(all, null, 2), { mode: 0o600, flag: "wx" }); // new file, never through a planted symlink
    await rename(temporary, this.path);
  }

  async load(host: string) {
    try {
      return (await this.readAll())[host];
    } catch (error) {
      throw new StoreUnreadableError((error as Error).message);
    }
  }

  async save(host: string, credentials: StoredCredentials): Promise<SaveResult> {
    const all = await this.readAll();
    all[host] = credentials;
    await this.writeAll(all);
    return { kind: "file" as const, location: this.path };
  }

  async clear(host: string) {
    let all: Record<string, StoredCredentials>;
    try {
      all = await this.readAll();
    } catch {
      await rm(this.path, { force: true }); // nothing valid in it to keep: a logout still has to end the login
      return;
    }
    if (!(host in all)) return;
    delete all[host];
    if (Object.keys(all).length === 0) await rm(this.path, { force: true });
    else await this.writeAll(all);
  }
}

/** The system keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux). */
export class KeychainStore implements CredentialStore {
  constructor(private readonly keyring: KeyringModule) {}

  private entry(host: string): KeyringEntry {
    return new this.keyring.Entry(SERVICE, host);
  }

  async load(host: string) {
    try {
      return parse(this.entry(host).getPassword());
    } catch (error) {
      // Locked, or refusing this program (the macOS keychain asks per binary): the file store still gets a look,
      // and the person is told once on stderr, since "not signed in" would be a misleading answer.
      if (!KeychainStore.warned) {
        KeychainStore.warned = true;
        process.stderr.write("lab019-mcp: warning: the system keychain could not be read; run `npx lab019-mcp login` again if you are not signed in.\n");
      }
      throw new StoreUnreadableError(`the system keychain could not be read (${(error as Error).message.slice(0, 80)})`);
    }
  }
  private static warned = false;

  async save(host: string, credentials: StoredCredentials): Promise<SaveResult> {
    this.entry(host).setPassword(JSON.stringify(credentials));
    return { kind: "keychain" as const, location: "system keychain" };
  }

  async clear(host: string) {
    this.entry(host).deletePassword(); // an error here is a real failure to delete: the caller says so
  }
}

/**
 * Keychain first, file as the declared fallback. `LAB019_CREDENTIALS=file` skips the keychain.
 * Load looks in both (a login made by another tool or before a keychain appeared keeps working).
 */
export class DefaultStore implements CredentialStore {
  private keychain: Promise<KeychainStore | undefined> | undefined;

  constructor(
    private readonly file: FileStore = new FileStore(),
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly keyringLoader: () => Promise<KeyringModule | undefined> = loadKeyring,
  ) {}

  private getKeychain(): Promise<KeychainStore | undefined> {
    if (this.env.LAB019_CREDENTIALS?.trim().toLowerCase() === "file") return Promise.resolve(undefined);
    this.keychain ??= this.keyringLoader().then((module) => (module ? new KeychainStore(module) : undefined));
    return this.keychain;
  }

  async load(host: string) {
    const keychain = await this.getKeychain();
    let unreadable: StoreUnreadableError | undefined;
    try {
      const found = await keychain?.load(host);
      if (found) return found;
    } catch (error) {
      if (!(error instanceof StoreUnreadableError)) throw error;
      unreadable = error;
    }
    const fromFile = await this.file.load(host);
    if (!fromFile && unreadable) throw unreadable; // it may well be in the keychain we could not read: not "signed out"
    return fromFile;
  }

  async save(host: string, credentials: StoredCredentials): Promise<SaveResult> {
    const keychain = await this.getKeychain();
    if (keychain) {
      try {
        const saved = await keychain.save(host, credentials);
        await this.file.clear(host).catch(() => undefined); // a stale copy in the file would outlive a logout from the keychain
        return saved;
      } catch {
        const saved = await this.file.save(host, credentials);
        // an older session left in the keychain would be read first and shadow this one
        await keychain.clear(host).catch(() => undefined);
        return { ...saved, note: "the system keychain refused to store the session; saved in a file instead" };
      }
    }
    const saved = await this.file.save(host, credentials);
    const forced = this.env.LAB019_CREDENTIALS?.trim().toLowerCase() === "file";
    return {
      ...saved,
      note: forced
        ? "LAB019_CREDENTIALS=file: saved in a file"
        : "the system keychain is not available here; saved in a file instead",
    };
  }

  async clear(host: string) {
    const keychain = await this.getKeychain();
    let failure: unknown;
    try {
      await keychain?.clear(host);
    } catch (error) {
      failure = error;
    }
    await this.file.clear(host);
    if (failure) throw new Error("the saved session could not be deleted from the system keychain: delete it there (service \"lab019-mcp\")");
  }
}
