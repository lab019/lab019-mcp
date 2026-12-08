import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ErrorCode,
  McpError,
  CallToolRequestSchema,
  CallToolResultSchema,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  ListPromptsRequestSchema,
  ListPromptsResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import { isAuthError } from "./errors.js";
import { VERSION } from "./version.js";
import {
  UPLOAD_TOOL_NAME,
  UPLOAD_URL_TOOL,
  runUploadContacts,
  uploadContactsTool,
  type UploadOptions,
} from "./upload.js";

/** Calls may wait for a human confirmation or a long send: a generous cap, never a business rule. */
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export interface BridgeOptions {
  remote: Client;
  upload?: UploadOptions;
}

/**
 * Stdio MCP server that only forwards to the remote. Nothing here knows a Lab019 tool, package or
 * rule: lists and calls go live to the server (a new remote tool shows up without a new release of
 * the package). The only tool of its own is `upload_contacts`, advertised only when the remote
 * offers the tool that creates the upload URL.
 */
export function createBridge({ remote, upload }: BridgeOptions): Server {
  const remoteCaps = remote.getServerCapabilities() ?? {};
  const capabilities: ServerCapabilities = {};
  capabilities.tools = {};
  if (remoteCaps.prompts) capabilities.prompts = {};
  if (remoteCaps.resources) capabilities.resources = {};

  const server = new Server(
    { name: "lab019-mcp", version: VERSION },
    { capabilities, instructions: remote.getInstructions() },
  );
  const opts = (extra?: { signal?: AbortSignal }) => ({ timeout: REQUEST_TIMEOUT_MS, signal: extra?.signal });
  /** A 401 from the remote (revoked token) becomes a clear message; anything else passes through as is. */
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (isAuthError(error)) {
        throw new McpError(
          ErrorCode.InternalError,
          "Lab019 token invalid, revoked or missing (HTTP 401): create a new personal token and update LAB019_TOKEN.",
        );
      }
      throw error;
    }
  };

  /** Names from ALL pages of the remote's `tools/list` (offering the upload must not depend on the page). */
  const remoteToolNames = async (extra?: { signal?: AbortSignal }): Promise<Set<string>> => {
    const names = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const result = await remote.request(
        { method: "tools/list", params: cursor ? { cursor } : {} },
        ListToolsResultSchema,
        opts(extra),
      );
      for (const tool of result.tools) names.add(tool.name);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return names;
  };

  // Last decision about `upload_contacts`: avoids an extra `tools/list` on every call.
  let uploadState: { offered: boolean; remoteOwns: boolean } | undefined;
  const decideUpload = (names: Set<string>) => {
    uploadState = { offered: names.has(UPLOAD_URL_TOOL), remoteOwns: names.has(UPLOAD_TOOL_NAME) };
    return uploadState;
  };

  server.setRequestHandler(ListToolsRequestSchema, (req, extra) =>
    guard(async () => {
      const result = await remote.request(
        { method: "tools/list", params: req.params },
        ListToolsResultSchema,
        opts(extra),
      );
      if (result.nextCursor) return result; // only the last page gets the local tool
      const names = req.params?.cursor
        ? await remoteToolNames(extra)
        : new Set(result.tools.map((t) => t.name));
      const state = decideUpload(names);
      if (state.offered && !state.remoteOwns) result.tools.push(uploadContactsTool);
      return result;
    }),
  );

  server.setRequestHandler(CallToolRequestSchema, (req, extra) =>
    guard(async () => {
      if (req.params.name === UPLOAD_TOOL_NAME) {
        const state = uploadState ?? decideUpload(await remoteToolNames(extra));
        if (state.offered && !state.remoteOwns) {
          return runUploadContacts(remote, req.params.arguments ?? {}, upload);
        }
        // the remote has (or now has) a tool with that name: it wins
      }
      return remote.request({ method: "tools/call", params: req.params }, CallToolResultSchema, opts(extra));
    }),
  );

  if (capabilities.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, (req, extra) =>
      guard(() => remote.request({ method: "prompts/list", params: req.params }, ListPromptsResultSchema, opts(extra))),
    );
    server.setRequestHandler(GetPromptRequestSchema, (req, extra) =>
      guard(() => remote.request({ method: "prompts/get", params: req.params }, GetPromptResultSchema, opts(extra))),
    );
  }
  if (capabilities.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, (req, extra) =>
      guard(() => remote.request({ method: "resources/list", params: req.params }, ListResourcesResultSchema, opts(extra))),
    );
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (req, extra) =>
      guard(() =>
        remote.request(
          { method: "resources/templates/list", params: req.params },
          ListResourceTemplatesResultSchema,
          opts(extra),
        ),
      ),
    );
    server.setRequestHandler(ReadResourceRequestSchema, (req, extra) =>
      guard(() => remote.request({ method: "resources/read", params: req.params }, ReadResourceResultSchema, opts(extra))),
    );
  }
  return server;
}
