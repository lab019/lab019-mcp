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
  const opts = (extra?: { signal?: AbortSignal }) => ({ timeout: REQUEST_TIMEOUT_MS, signal: extra?.signal });
  /** 401 do remoto (token revogado) vira mensagem clara; o resto passa como veio. */
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (isAuthError(error)) {
        throw new McpError(
          ErrorCode.InternalError,
          "Token do Lab019 inválido, revogado ou ausente (HTTP 401): gere um novo token pessoal e atualize LAB019_TOKEN.",
        );
      }
      throw error;
    }
  };

  /** Nomes de TODAS as páginas de `tools/list` do remoto (a oferta do upload não pode depender da página). */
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

  // Última decisão sobre `upload_contacts`: evita um `tools/list` extra a cada chamada.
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
      if (result.nextCursor) return result; // só a última página recebe a ferramenta local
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
        // o remoto tem (ou passou a ter) a ferramenta com esse nome: ele manda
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
