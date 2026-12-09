import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline/promises";
import type { ClientCache, CredentialStore, StoredCredentials } from "./credentials.js";
import {
  buildAuthorizeUrl,
  discoverEndpoints,
  exchangeCode,
  newPkce,
  newState,
  OAuthError,
  registerClient,
} from "./oauth.js";

/**
 * The fixed port of the return address. It is fixed because the server matches the registered address exactly, port
 * included: a stable address is what lets the registered client be reused at the next login. With `--no-browser` the
 * page at this address will not load, the address is what counts.
 */
export const CALLBACK_PORT = 53682;
export const PASTE_REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}/callback`;

export interface LoginOptions {
  baseUrl: string;
  /** Any package of the server: it only locates the sign-in server. */
  pkg: string;
  store: CredentialStore;
  /** Do not open a browser or listen on a port: print the address and ask for the address the browser ends up on. */
  noBrowser?: boolean;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => void | Promise<void>;
  /** Reads one line typed by the person (only in `--no-browser`). */
  readLine?: (prompt: string) => Promise<string>;
  /** Messages for the person (stderr by default). */
  out?: (message: string) => void;
  /** How long to wait for the approval in the browser (default 5 minutes). */
  timeoutMs?: number;
  /** Where the registered client is remembered between logins. Without it every login registers a new one. */
  clients?: ClientCache;
  /** Port of the return address (default 53682). When it is busy the browser mode takes a free one and registers anew. */
  callbackPort?: number;
}

export interface LoginResult {
  kind: "keychain" | "file";
  location: string;
  note?: string;
  credentials: StoredCredentials;
}

/** Opens `url` in the default browser. Failure is not an error: the address is also printed. */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  const [command, args]: [string, string[]] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${title}</h1><p>${text}</p>`;

/** Reads the `code` out of what the person pasted: the whole address, or just the code. Checks `state` when there is one. */
/** What the browser sent as `error`, reduced to a printable code (no escape sequences or line breaks). */
function safeErrorCode(value: string): string {
  return /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : "error";
}

export function codeFromPasted(pasted: string, expectedState: string): string {
  const text = pasted.trim();
  if (!text) throw new OAuthError("Nothing was pasted.");
  if (!/^https?:\/\//i.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new OAuthError("That is not a valid address.");
  }
  const error = url.searchParams.get("error");
  if (error) throw new OAuthError(`The sign-in was refused: ${safeErrorCode(error)}.`);
  if (url.searchParams.get("state") !== expectedState) {
    throw new OAuthError("The pasted address does not belong to this sign-in (state mismatch): start `login` again.");
  }
  const code = url.searchParams.get("code");
  if (!code) throw new OAuthError("The pasted address has no code: copy the whole address your browser ended up on.");
  return code;
}

/** Listens on 127.0.0.1 (never the network) for the redirect of the browser and resolves with the `code`. */
function waitForCallback(
  state: string,
  timeoutMs: number,
  preferredPort: number,
): { ready: Promise<number>; code: Promise<string>; close: () => void } {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  code.catch(() => undefined); // the caller awaits it later; never an unhandled rejection
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const send = (status: number, html: string) => res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    if (url.searchParams.get("state") !== state) {
      send(400, PAGE("Sign-in not recognized", "This page does not belong to the sign-in that is waiting. Go back to the terminal."));
      return; // a stray request does not end the real one
    }
    const error = url.searchParams.get("error");
    const received = url.searchParams.get("code");
    if (error || !received) {
      send(400, PAGE("Sign-in refused", "You can close this tab and go back to the terminal."));
      rejectCode(new OAuthError(`The sign-in was refused${error ? `: ${safeErrorCode(error)}` : ""}.`));
      return;
    }
    send(200, PAGE("Signed in to Lab019", "You can close this tab and go back to the terminal."));
    resolveCode(received);
  });
  const timer = setTimeout(() => rejectCode(new OAuthError("Timed out waiting for the sign-in in the browser. Run `login` again.")), timeoutMs);
  const ready = new Promise<number>((resolve, reject) => {
    const listen = (port: number) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" && port !== 0) listen(0); // the fixed port is taken: any free one will do
        else reject(error);
      });
      server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    };
    listen(preferredPort);
  });
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  };
  return { ready, code, close };
}

async function defaultReadLine(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

/** Asks the authorization endpoint whether it still accepts the client: a redirect means yes, 400/401/404 mean it does not know it. */
async function clientIsAccepted(authorizeUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(authorizeUrl, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel().catch(() => undefined);
    return ![400, 401, 404].includes(response.status); // 408, 429, 403 of a WAF... are not "the server does not know it"
  } catch {
    return true; // cannot tell (network): keep the client, the login itself will say what is wrong
  }
}

/**
 * Signs in with OAuth 2.1 and PKCE against the server that guards `mcp.lab019.ai`, and stores the session
 * (the system keychain; a declared file as fallback). The password never goes through this program:
 * it is typed on the Lab019 page in the browser.
 */
export async function login(options: LoginOptions): Promise<LoginResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const out = options.out ?? ((message: string) => void process.stderr.write(`${message}\n`));
  const endpoints = await discoverEndpoints(options.baseUrl, options.pkg, fetchImpl);
  const state = newState();
  const pkce = newPkce();
  let callback: ReturnType<typeof waitForCallback> | undefined;
  const port = options.callbackPort ?? CALLBACK_PORT;
  try {
    let redirectUri = `http://127.0.0.1:${port}/callback`;
    if (!options.noBrowser) {
      callback = waitForCallback(state, options.timeoutMs ?? 5 * 60_000, port);
      redirectUri = `http://127.0.0.1:${await callback.ready}/callback`;
    }
    const clients = redirectUri === `http://127.0.0.1:${port}/callback` ? options.clients : undefined; // only a stable address is worth remembering
    let clientId: string;
    let url: string;
    const remembered = await clients?.load(endpoints.issuer);
    if (remembered && remembered.redirect_uri === redirectUri) {
      clientId = remembered.client_id;
      url = buildAuthorizeUrl(endpoints, clientId, redirectUri, pkce, state);
      if (!(await clientIsAccepted(url, fetchImpl))) {
        await clients?.forget(endpoints.issuer); // the server no longer knows it: register again
        clientId = await registerClient(endpoints, redirectUri, fetchImpl);
        await clients?.save(endpoints.issuer, { client_id: clientId, redirect_uri: redirectUri });
        url = buildAuthorizeUrl(endpoints, clientId, redirectUri, pkce, state);
      }
    } else {
      clientId = await registerClient(endpoints, redirectUri, fetchImpl);
      await clients?.save(endpoints.issuer, { client_id: clientId, redirect_uri: redirectUri });
      url = buildAuthorizeUrl(endpoints, clientId, redirectUri, pkce, state);
    }
    let code: string;
    if (callback) {
      out(`Opening the browser to sign in to Lab019. If it does not open, go to:\n\n${url}\n\nWaiting for you to approve...`);
      try {
        await (options.openBrowser ?? openInBrowser)(url);
      } catch {
        // the address above is enough
      }
      code = await callback.code;
    } else {
      out(
        `Open this address in any browser, sign in and approve:\n\n${url}\n\n` +
          `Your browser will then try to open an address starting with ${PASTE_REDIRECT_URI} and show an error page: that is expected. ` +
          "Copy the whole address from the browser's address bar (or only the value after `code=`) and paste it here.",
      );
      code = codeFromPasted(await (options.readLine ?? defaultReadLine)("Address or code: "), state);
    }
    const credentials = await exchangeCode(endpoints, clientId, redirectUri, code, pkce.verifier, fetchImpl);
    const saved = await options.store.save(new URL(options.baseUrl).host, credentials);
    return { ...saved, credentials };
  } finally {
    callback?.close();
  }
}
