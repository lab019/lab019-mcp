import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ErrorCode,
  McpError,
  ListToolsResultSchema,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

/** Same cap the bridge uses when it walks a paginated `tools/list`. */
const MAX_PAGES = 50;

type RequestOptions = { timeout?: number; signal?: AbortSignal };

/**
 * Several Lab019 packages behind one stdio connection. It looks like a single remote to the bridge:
 * `tools/list` is the union of the packages' tools (one page, no cursor; the first package in the
 * list keeps a name that repeats), and `tools/call` goes to the package that listed the tool.
 * Tools only: prompts and resources are not combined (the capability is not advertised), because
 * their names and URIs have no owner the bridge could pick without guessing.
 */
export function combineRemotes(remotes: Client[]): Client {
  if (remotes.length === 0) throw new Error("At least one package is required.");
  const owners = new Map<string, Client>();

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

  /** Lists every package (in parallel) and rebuilds the name → package map. */
  const refresh = async (options?: RequestOptions): Promise<Tool[]> => {
    const lists = await Promise.all(remotes.map((remote) => listAll(remote, options)));
    const merged = new Map<string, Tool>();
    owners.clear();
    lists.forEach((tools, index) => {
      for (const tool of tools) {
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
      if (!owner) {
        await refresh(options); // a tool added after the last list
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
