import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

/** Única ferramenta própria da ponte: manda a planilha direto ao servidor, sem passar pelo modelo. */
export const UPLOAD_TOOL_NAME = "upload_contacts";
/** Ferramenta REMOTA que cria a URL de upload assinada; a ponte só anuncia o upload se o remoto a tiver. */
export const UPLOAD_URL_TOOL = "create_contacts_upload";
/** Teto local de segurança; o limite de verdade vem do servidor (`max_bytes`), vale o menor. */
export const LOCAL_MAX_BYTES = 50 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export interface UploadOptions {
  fetchImpl?: typeof fetch;
  maxBytes?: number;
}

export const uploadContactsTool: Tool = {
  name: UPLOAD_TOOL_NAME,
  description:
    "Envia uma planilha de contatos (CSV ou XLSX) do computador da pessoa direto ao Lab019, sem passar o conteúdo pelo modelo. " +
    "Devolve um `upload_id` para usar em `create_outbound_dispatch`; a validação, o opt-out e o bloqueio de leads continuam no servidor.",
  inputSchema: {
    type: "object",
    properties: {
      caminho: {
        type: "string",
        description: "Caminho do arquivo .csv ou .xlsx neste computador (aceita ~ no início).",
      },
    },
    required: ["caminho"],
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

interface UploadTicket {
  uploadUrl: string;
  uploadId: string;
  method: string;
  headers: Record<string, string>;
  maxBytes?: number;
}

/** Lê o resultado de `create_contacts_upload`: `structuredContent` ou JSON no primeiro texto. */
function parseTicket(result: CallToolResult): UploadTicket | string {
  if (result.isError) {
    const text = result.content.find((c) => c.type === "text");
    return text && "text" in text ? text.text : "O Lab019 recusou o upload.";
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
    return "Resposta inesperada do Lab019 ao criar o upload (faltam upload_url e upload_id).";
  }
  const headers: Record<string, string> = {};
  if (d?.headers && typeof d.headers === "object") {
    for (const [k, v] of Object.entries(d.headers as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  return {
    uploadUrl: url,
    uploadId: id,
    method: typeof d?.method === "string" ? d.method.toUpperCase() : "PUT",
    headers,
    maxBytes: typeof d?.max_bytes === "number" ? d.max_bytes : undefined,
  };
}

function isLocalHost(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export async function runUploadContacts(
  remote: Client,
  args: Record<string, unknown>,
  options: UploadOptions = {},
): Promise<CallToolResult> {
  const caminho = args.caminho;
  if (typeof caminho !== "string" || !caminho.trim()) return fail("Informe o `caminho` do arquivo.");
  const file = expandPath(caminho.trim());
  const ext = extname(file).toLowerCase();
  const contentType = CONTENT_TYPES[ext];
  if (!contentType) return fail("Só CSV (.csv) e Excel (.xlsx) são aceitos.");

  let size: number;
  try {
    const info = await stat(file);
    if (!info.isFile()) return fail("O caminho informado não é um arquivo.");
    size = info.size;
  } catch {
    return fail("Não encontrei o arquivo no caminho informado.");
  }
  const localMax = options.maxBytes ?? LOCAL_MAX_BYTES;
  if (size === 0) return fail("O arquivo está vazio.");
  if (size > localMax) return fail(`Arquivo grande demais (${size} bytes; limite local ${localMax}).`);

  const ticketResult = await remote.request(
    {
      method: "tools/call",
      params: {
        name: UPLOAD_URL_TOOL,
        arguments: { filename: basename(file), size_bytes: size, content_type: contentType },
      },
    },
    CallToolResultSchema,
  );
  const ticket = parseTicket(ticketResult);
  if (typeof ticket === "string") return fail(ticket);
  if (ticket.maxBytes !== undefined && size > ticket.maxBytes) {
    return fail(`Arquivo acima do limite do Lab019 (${size} bytes; limite ${ticket.maxBytes}).`);
  }

  let target: URL;
  try {
    target = new URL(ticket.uploadUrl);
  } catch {
    return fail("O Lab019 devolveu uma URL de upload inválida.");
  }
  if (target.protocol !== "https:" && !(target.protocol === "http:" && isLocalHost(target))) {
    return fail("A URL de upload não é HTTPS; recusei por segurança.");
  }

  const body = await readFile(file);
  const doFetch = options.fetchImpl ?? fetch;
  // A URL é assinada: o token do Lab019 NUNCA vai junto (o armazenamento não é o Lab019).
  const response = await doFetch(target, {
    method: ticket.method,
    headers: { "Content-Type": contentType, ...ticket.headers },
    body,
  });
  if (!response.ok) return fail(`O envio da planilha falhou (HTTP ${response.status}).`);

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          upload_id: ticket.uploadId,
          arquivo: basename(file),
          bytes: size,
          proximo_passo: "Use este upload_id em create_outbound_dispatch.",
        }),
      },
    ],
  };
}
