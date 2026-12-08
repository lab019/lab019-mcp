import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { describeRemoteError } from "./errors.js";

/** Única ferramenta própria da ponte: manda a planilha direto ao servidor, sem passar pelo modelo. */
export const UPLOAD_TOOL_NAME = "upload_contacts";
/** Ferramenta REMOTA que cria a URL de upload assinada; a ponte só anuncia o upload se o remoto a tiver. */
export const UPLOAD_URL_TOOL = "create_contacts_upload";
/** Teto local de segurança; o limite de verdade vem do servidor (`max_bytes`), vale o menor. */
export const LOCAL_MAX_BYTES = 50 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 60 * 1000;
const PUT_TIMEOUT_MS = 5 * 60 * 1000;
/** Cabeçalhos que o remoto pode pedir no PUT assinado (nunca Authorization, Host etc.). */
const ALLOWED_HEADER = /^(content-type|content-md5|x-amz-[a-z0-9-]+)$/i;
/** Hospedagens aceitas para a URL de upload além do próprio host do servidor MCP. */
const DEFAULT_UPLOAD_HOSTS = ["lab019.ai", "*.lab019.ai", "*.amazonaws.com"];

const CONTENT_TYPES: Record<string, string> = {
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export interface UploadOptions {
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  /** Servidor MCP (para aceitar a URL de upload no mesmo host, inclusive http em localhost nos testes). */
  baseUrl?: string;
  /** Pastas de onde a ponte pode ler (padrão: Downloads, Documents e Desktop; `LAB019_UPLOAD_ROOTS` troca). */
  allowedRoots?: string[];
  /** Hosts extras aceitos para a URL de upload (`LAB019_UPLOAD_HOSTS`, separados por vírgula). */
  allowedHosts?: string[];
}

export const uploadContactsTool: Tool = {
  name: UPLOAD_TOOL_NAME,
  description:
    "Envia uma planilha de contatos (CSV ou XLSX) do computador da pessoa direto ao Lab019, sem passar o conteúdo pelo modelo. " +
    "Devolve um `upload_id` para usar na ferramenta remota que cria ou valida o disparo. " +
    "Só lê arquivos das pastas liberadas (por padrão Downloads, Documents e Desktop).",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Caminho do arquivo .csv ou .xlsx neste computador (aceita ~ no início).",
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
  // `${user_config...}` literal = o cliente não substituiu o campo vazio: vale o padrão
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
      // pasta que não existe neste computador: ignora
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

/** Lê o resultado de `create_contacts_upload`: `structuredContent` ou JSON no primeiro texto. */
function parseTicket(result: CallToolResult): UploadTicket | string {
  if (result.isError) {
    const text = result.content.find((c) => c.type === "text");
    return text && "text" in text ? clip(text.text) : "O Lab019 recusou o upload.";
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
  if (d?.method !== undefined && String(d.method).toUpperCase() !== "PUT") {
    return "O Lab019 pediu um método de envio que a ponte não aceita; recusei por segurança.";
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

/** A URL de upload vem do remoto: só vale para https em host conhecido (ou o próprio servidor MCP). */
function checkUploadUrl(target: URL, options: UploadOptions): string | undefined {
  let baseHost: string | undefined;
  try {
    if (options.baseUrl) baseHost = new URL(options.baseUrl).hostname;
  } catch {
    baseHost = undefined;
  }
  const sameAsServer = baseHost !== undefined && target.hostname === baseHost;
  const secure = target.protocol === "https:" || (target.protocol === "http:" && sameAsServer && isLocalHost(target.hostname));
  if (!secure) return "A URL de upload não é HTTPS; recusei por segurança.";
  const hosts = [...DEFAULT_UPLOAD_HOSTS, ...(options.allowedHosts ?? [])];
  if (!sameAsServer && !hosts.some((h) => hostMatches(target.hostname, h))) {
    return `O Lab019 devolveu um endereço de upload desconhecido (${target.hostname}); recusei por segurança.`;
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
    return { error: "Não encontrei o arquivo no caminho informado." };
  }
  const roots = options.allowedRoots ?? defaultRoots();
  if (!(await isInsideAllowedRoots(real, roots))) {
    return {
      error:
        "Este arquivo está fora das pastas liberadas para envio (Downloads, Documents e Desktop). " +
        "Mova a planilha para uma delas ou libere outra pasta com LAB019_UPLOAD_ROOTS.",
    };
  }
  let handle;
  try {
    handle = await open(real, "r");
    const info = await handle.stat();
    if (!info.isFile()) return { error: "O caminho informado não é um arquivo." };
    if (info.size === 0) return { error: "O arquivo está vazio." };
    if (info.size > localMax) return { error: `Arquivo grande demais (${info.size} bytes; limite local ${localMax}).` };
    const body = await handle.readFile();
    if (body.length !== info.size) return { error: "O arquivo mudou durante a leitura; tente de novo." };
    return { body };
  } catch {
    return { error: "Não consegui ler o arquivo." };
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
  if (typeof path !== "string" || !path.trim()) return fail("Informe o `path` do arquivo.");
  const file = expandPath(path.trim());
  const contentType = CONTENT_TYPES[extname(file).toLowerCase()];
  if (!contentType) return fail("Só CSV (.csv) e Excel (.xlsx) são aceitos.");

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
    return fail(`Arquivo acima do limite do Lab019 (${size} bytes; limite ${ticket.maxBytes}).`);
  }

  let target: URL;
  try {
    target = new URL(ticket.uploadUrl);
  } catch {
    return fail("O Lab019 devolveu uma URL de upload inválida.");
  }
  const refused = checkUploadUrl(target, options);
  if (refused) return fail(refused);

  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    // A URL é assinada: o token do Lab019 NUNCA vai junto (o armazenamento não é o Lab019).
    // Redirecionamento seria o corpo indo para outro host: recusado.
    response = await doFetch(target, {
      method: "PUT",
      headers: { "Content-Type": contentType, ...ticket.headers },
      body: new Uint8Array(body),
      redirect: "error",
      signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
    });
  } catch {
    return fail("O envio da planilha falhou por erro de rede; tente de novo.");
  }
  if (!response.ok) return fail(`O envio da planilha falhou (HTTP ${response.status}).`);

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          upload_id: ticket.uploadId,
          file_name: basename(file),
          bytes: size,
          next_step: "Use este upload_id na ferramenta remota que cria ou valida o disparo.",
        }),
      },
    ],
  };
}
