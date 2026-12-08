import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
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
import { VERSION } from "./version.js";
import {
  UPLOAD_TOOL_NAME,
  UPLOAD_URL_TOOL,
  runUploadContacts,
  uploadContactsTool,
  type UploadOptions,
} from "./upload.js";

/** Chamadas podem esperar confirmação humana ou envio longo: teto generoso, nunca regra de negócio. */
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export interface BridgeOptions {
  remote: Client;
  upload?: UploadOptions;
}

/**
 * Servidor MCP stdio que só repassa ao remoto. Nada aqui conhece ferramenta, pacote ou regra do
 * Lab019: listas e chamadas vão ao vivo ao servidor (uma ferramenta nova do remoto aparece sem
 * nova versão do pacote). A única ferramenta própria é `upload_contacts`, que só é anunciada
 * quando o remoto oferece a ferramenta que cria a URL de upload.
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
  const opts = { timeout: REQUEST_TIMEOUT_MS };

  server.setRequestHandler(ListToolsRequestSchema, async (req) => {
    const result = await remote.request(
      { method: "tools/list", params: req.params },
      ListToolsResultSchema,
      opts,
    );
    const offersUpload = result.tools.some((t) => t.name === UPLOAD_URL_TOOL);
    const taken = result.tools.some((t) => t.name === UPLOAD_TOOL_NAME);
    if (offersUpload && !taken) result.tools.push(uploadContactsTool);
    return result;
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === UPLOAD_TOOL_NAME) {
      const listed = await remote.request(
        { method: "tools/list", params: {} },
        ListToolsResultSchema,
        opts,
      );
      if (listed.tools.some((t) => t.name === UPLOAD_TOOL_NAME)) {
        // o remoto passou a ter a ferramenta com esse nome: ele manda
        return remote.request({ method: "tools/call", params: req.params }, CallToolResultSchema, opts);
      }
      return runUploadContacts(remote, req.params.arguments ?? {}, upload);
    }
    return remote.request({ method: "tools/call", params: req.params }, CallToolResultSchema, opts);
  });

  if (capabilities.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, (req) =>
      remote.request({ method: "prompts/list", params: req.params }, ListPromptsResultSchema, opts),
    );
    server.setRequestHandler(GetPromptRequestSchema, (req) =>
      remote.request({ method: "prompts/get", params: req.params }, GetPromptResultSchema, opts),
    );
  }
  if (capabilities.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, (req) =>
      remote.request({ method: "resources/list", params: req.params }, ListResourcesResultSchema, opts),
    );
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (req) =>
      remote.request(
        { method: "resources/templates/list", params: req.params },
        ListResourceTemplatesResultSchema,
        opts,
      ),
    );
    server.setRequestHandler(ReadResourceRequestSchema, (req) =>
      remote.request({ method: "resources/read", params: req.params }, ReadResourceResultSchema, opts),
    );
  }
  return server;
}
