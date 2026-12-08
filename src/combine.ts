import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describeRemoteError } from "./errors.js";
import {
  ErrorCode,
  McpError,
  ListToolsResultSchema,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

/** Same cap the bridge uses when it walks a paginated `tools/list`. */
const MAX_PAGES = 50;

/** A tool name no package listed refreshes the lists at most this often: an invented name must not cost N requests each time. */
const REFRESH_COOLDOWN_MS = 30_000;

type RequestOptions = { timeout?: number; signal?: AbortSignal };

export interface CombinedPackage {
  name: string;
  remote: Client;
}

export interface CombineOptions {
  /** Where the "package left out" warning goes (default: stderr, never stdout, which is the protocol channel). */
  warn?: (message: string) => void;
  refreshCooldownMs?: number;
  now?: () => number;
}

/**
 * Several Lab019 packages behind one stdio connection. It looks like a single remote to the bridge:
 * `tools/list` is the union of the packages' tools (one page, no cursor; the first package in the
 * list keeps a name that repeats), and `tools/call` goes to the package that listed the tool.
 * A package that fails to list is left out (with a warning, once per failure streak) and the others
 * keep working; only when every package fails does the list fail, with the first error.
 * Tools only: prompts and resources are not combined (the capability is not advertised), because
 * their names and URIs have no owner the bridge could pick without guessing.
 */
export function combineRemotes(packages: CombinedPackage[], options: CombineOptions = {}): Client {
  if (packages.length === 0) throw new Error("At least one package is required.");
  const remotes = packages.map((entry) => entry.remote);
  const warn = options.warn ?? ((message: string) => void process.stderr.write(`${message}\n`));
  const cooldown = options.refreshCooldownMs ?? REFRESH_COOLDOWN_MS;
  const now = options.now ?? Date.now;
  const owners = new Map<string, Client>();
  const warned = new Set<string>(); // packages already reported in the current failure streak
  let lastRefresh = Number.NEGATIVE_INFINITY;

  const listAll = async (remote: Client, options?: RequestOptions): Promise<Tool[]> => {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await remote.request(
        { method: "tools/list", params: cursor ? { cursor } : {} },
        ListToolsResultSchema,
        options,
      );
      tools.push(...result.tools);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  };

  /** Lists every package (in parallel) and rebuilds the name → package map; a failing package is left out. */
  const refresh = async (options?: RequestOptions): Promise<Tool[]> => {
    const settled = await Promise.allSettled(remotes.map((remote) => listAll(remote, options)));
    lastRefresh = now();
    const failures = settled.flatMap((result, index) => (result.status === "rejected" ? [{ index, reason: result.reason }] : []));
    if (failures.length === settled.length) throw failures[0]?.reason;
    const merged = new Map<string, Tool>();
    owners.clear();
    settled.forEach((result, index) => {
      const name = (packages[index] as CombinedPackage).name;
      if (result.status === "rejected") {
        if (!warned.has(name)) {
          warned.add(name);
          warn(`lab019-mcp: package ${JSON.stringify(name)} is unavailable and was left out of the list: ${describeRemoteError(result.reason)}`);
        }
        return;
      }
      warned.delete(name);
      for (const tool of result.value) {
        if (merged.has(tool.name)) continue;
        merged.set(tool.name, tool);
        owners.set(tool.name, remotes[index] as Client);
      }
    });
    return [...merged.values()];
  };

  const request = async (req: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: RequestOptions) => {
    if (req.method === "tools/list") return { tools: await refresh(options) };
    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      let owner = owners.get(name);
      if (!owner && now() - lastRefresh >= cooldown) {
        await refresh(options); // a tool added after the last list; not again for every invented name
        owner = owners.get(name);
      }
      if (!owner) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      return owner.request(req as never, schema as never, options);
    }
    throw new McpError(ErrorCode.MethodNotFound, `${req.method} is not available when several packages are connected`);
  };

  const instructions = remotes
    .map((remote) => remote.getInstructions())
    .filter((text): text is string => Boolean(text));
  const capabilities: ServerCapabilities = { tools: {} };
  return {
    request,
    getServerCapabilities: () => capabilities,
    getInstructions: () => (instructions.length ? [...new Set(instructions)].join("\n\n") : undefined),
  } as unknown as Client;
}
