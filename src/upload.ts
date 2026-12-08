import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { describeRemoteError } from "./errors.js";

/** The bridge's only own tool: sends the spreadsheet straight to the server, without passing through the model. */
export const UPLOAD_TOOL_NAME = "upload_contacts";
/** REMOTE tool that creates the signed upload URL; the bridge only advertises the upload if the remote has it. */
export const UPLOAD_URL_TOOL = "create_contacts_upload";
/** Local safety cap; the real limit comes from the server (`max_bytes`), and the lower one wins. */
export const LOCAL_MAX_BYTES = 50 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 60 * 1000;
const PUT_TIMEOUT_MS = 5 * 60 * 1000;
/** Headers the remote may ask for on the signed PUT (never Authorization, Host, etc.). */
const ALLOWED_HEADER = /^(content-type|content-md5|x-amz-[a-z0-9-]+)$/i;
/** Hosts accepted for the upload URL besides the MCP server's own host. */
const DEFAULT_UPLOAD_HOSTS = ["lab019.ai", "*.lab019.ai", "*.amazonaws.com"];

const CONTENT_TYPES: Record<string, string> = {
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export interface UploadOptions {
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  /** MCP server (to accept the upload URL on the same host, including http on localhost in tests). */
  baseUrl?: string;
  /** Folders the bridge may read from (default: Downloads, Documents and Desktop; `LAB019_UPLOAD_ROOTS` replaces them). */
  allowedRoots?: string[];
  /** Extra hosts accepted for the upload URL (`LAB019_UPLOAD_HOSTS`, comma-separated). */
  allowedHosts?: string[];
}

export const uploadContactsTool: Tool = {
  name: UPLOAD_TOOL_NAME,
  description:
    "Uploads a contact spreadsheet (CSV or XLSX) from the person's computer straight to Lab019, without passing the content through the model. " +
    "Returns an `upload_id` to use in the remote tool that creates or validates the dispatch. " +
    "Only reads files from the allowed folders (by default Downloads, Documents and Desktop).",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path of the .csv or .xlsx file on this computer (a leading ~ is accepted).",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function expandPath(path: string): string {
  if (path === "~" || path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(path);
}

export function defaultRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  // a literal `${user_config...}` means the client did not substitute the empty field: use the default
  const configured = env.LAB019_UPLOAD_ROOTS?.split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("${"));
  if (configured?.length) return configured.map(expandPath);
  const home = homedir();
  return ["Downloads", "Documents", "Desktop"].map((d) => join(home, d));
}

function insideRoot(real: string, root: string): boolean {
  const rel = relative(root, real);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function isInsideAllowedRoots(real: string, roots: string[]): Promise<boolean> {
  for (const root of roots) {
    try {
      if (insideRoot(real, await realpath(root))) return true;
    } catch {
      // a folder that does not exist on this computer: ignore
    }
  }
  return false;
}

interface UploadTicket {
  uploadUrl: string;
  uploadId: string;
  headers: Record<string, string>;
  maxBytes?: number;
}

function clip(text: string): string {
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** Parses the result of `create_contacts_upload`: `structuredContent` or JSON in the first text. */
function parseTicket(result: CallToolResult): UploadTicket | string {
  if (result.isError) {
    const text = result.content.find((c) => c.type === "text");
    return text && "text" in text ? clip(text.text) : "Lab019 refused the upload.";
  }
  let data: unknown = result.structuredContent;
  if (!data) {
    const text = result.content.find((c) => c.type === "text");
    if (text && "text" in text) {
      try {
        data = JSON.parse(text.text);
      } catch {
        data = undefined;
      }
    }
  }
  const d = data as Record<string, unknown> | undefined;
  const url = d?.upload_url;
  const id = d?.upload_id;
  if (typeof url !== "string" || typeof id !== "string") {
    return "Unexpected response from Lab019 when creating the upload (upload_url and upload_id are missing).";
  }
  if (d?.method !== undefined && String(d.method).toUpperCase() !== "PUT") {
    return "Lab019 asked for an upload method the bridge does not accept; refused for safety.";
  }
  const headers: Record<string, string> = {};
  if (d?.headers && typeof d.headers === "object") {
    for (const [k, v] of Object.entries(d.headers as Record<string, unknown>)) {
      if (typeof v === "string" && ALLOWED_HEADER.test(k)) headers[k] = v;
    }
  }
  const max = d?.max_bytes;
  return {
    uploadUrl: url,
    uploadId: id,
    headers,
    maxBytes: typeof max === "number" && Number.isFinite(max) && max > 0 ? max : undefined,
  };
}

function isLocalHost(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

function hostMatches(hostname: string, pattern: string): boolean {
  const p = pattern.toLowerCase();
  const h = hostname.toLowerCase();
  return p.startsWith("*.") ? h.endsWith(p.slice(1)) : h === p;
}

/** The upload URL comes from the remote: only https on a known host (or the MCP server itself) is accepted. */
function checkUploadUrl(target: URL, options: UploadOptions): string | undefined {
  let baseHost: string | undefined;
  try {
    if (options.baseUrl) baseHost = new URL(options.baseUrl).hostname;
  } catch {
    baseHost = undefined;
  }
  const sameAsServer = baseHost !== undefined && target.hostname === baseHost;
  const secure = target.protocol === "https:" || (target.protocol === "http:" && sameAsServer && isLocalHost(target.hostname));
  if (!secure) return "The upload URL is not HTTPS; refused for safety.";
  const hosts = [...DEFAULT_UPLOAD_HOSTS, ...(options.allowedHosts ?? [])];
  if (!sameAsServer && !hosts.some((h) => hostMatches(target.hostname, h))) {
    return `Lab019 returned an unknown upload address (${target.hostname}); refused for safety.`;
  }
  return undefined;
}

export function uploadHostsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.LAB019_UPLOAD_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
}

async function readAllowedFile(file: string, options: UploadOptions, localMax: number) {
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    return { error: "I could not find a file at that path." };
  }
  const roots = options.allowedRoots ?? defaultRoots();
  if (!(await isInsideAllowedRoots(real, roots))) {
    return {
      error:
        "This file is outside the folders allowed for upload (Downloads, Documents and Desktop). " +
        "Move the spreadsheet into one of them or allow another folder with LAB019_UPLOAD_ROOTS.",
    };
  }
  let handle;
  try {
    handle = await open(real, "r");
    const info = await handle.stat();
    if (!info.isFile()) return { error: "The given path is not a file." };
    if (info.size === 0) return { error: "The file is empty." };
    if (info.size > localMax) return { error: `File too large (${info.size} bytes; local limit ${localMax}).` };
    const body = await handle.readFile();
    if (body.length !== info.size) return { error: "The file changed while being read; try again." };
    return { body };
  } catch {
    return { error: "Could not read the file." };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function runUploadContacts(
  remote: Client,
  args: Record<string, unknown>,
  options: UploadOptions = {},
): Promise<CallToolResult> {
  const path = args.path;
  if (typeof path !== "string" || !path.trim()) return fail("Provide the file `path`.");
  const file = expandPath(path.trim());
  const contentType = CONTENT_TYPES[extname(file).toLowerCase()];
  if (!contentType) return fail("Only CSV (.csv) and Excel (.xlsx) files are accepted.");

  const read = await readAllowedFile(file, options, options.maxBytes ?? LOCAL_MAX_BYTES);
  if ("error" in read) return fail(read.error as string);
  const body = read.body as Buffer;
  const size = body.length;

  let ticketResult: CallToolResult;
  try {
    ticketResult = await remote.request(
      {
        method: "tools/call",
        params: {
          name: UPLOAD_URL_TOOL,
          arguments: { filename: basename(file), size_bytes: size, content_type: contentType },
        },
      },
      CallToolResultSchema,
      { timeout: REMOTE_TIMEOUT_MS },
    );
  } catch (error) {
    return fail(describeRemoteError(error));
  }
  const ticket = parseTicket(ticketResult);
  if (typeof ticket === "string") return fail(ticket);
  if (ticket.maxBytes !== undefined && size > ticket.maxBytes) {
    return fail(`File above Lab019's limit (${size} bytes; limit ${ticket.maxBytes}).`);
  }

  let target: URL;
  try {
    target = new URL(ticket.uploadUrl);
  } catch {
    return fail("Lab019 returned an invalid upload URL.");
  }
  const refused = checkUploadUrl(target, options);
  if (refused) return fail(refused);

  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    // The URL is signed: the Lab019 token NEVER goes along (the storage is not Lab019).
    // A redirect would send the body to another host: refused.
    response = await doFetch(target, {
      method: "PUT",
      headers: { "Content-Type": contentType, ...ticket.headers },
      body: new Uint8Array(body),
      redirect: "error",
      signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
    });
  } catch {
    return fail("The spreadsheet upload failed with a network error; try again.");
  }
  if (!response.ok) return fail(`The spreadsheet upload failed (HTTP ${response.status}).`);

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          upload_id: ticket.uploadId,
          file_name: basename(file),
          bytes: size,
          next_step: "Use this upload_id in the remote tool that creates or validates the dispatch.",
        }),
      },
    ],
  };
}
