import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createBridge } from "../src/bridge.js";
import { connectRemote } from "../src/remote.js";
import type { UploadOptions } from "../src/upload.js";

export interface FakeEdge {
  url: string;
  uploadUrl: string;
  /** tokens aceitos; remover um simula revogação */
  validTokens: Set<string>;
  seen: {
    authorization: (string | undefined)[];
    paths: string[];
    uploads: { auth?: string; type?: string; body: Buffer }[];
    /** argumentos recebidos por `create_contacts_upload` */
    uploadArgs: Record<string, unknown>[];
    /** argumentos recebidos pelas ferramentas de disparo */
    dispatchArgs: Record<string, unknown>[];
  };
  /** campos que substituem os do ticket devolvido por `create_contacts_upload` (testes de resposta hostil) */
  ticketOverride: Record<string, unknown>;
  /** status HTTP do "armazenamento" (padrão 200); 307 redireciona para outro host */
  storageStatus: number;
  addTool(name: string): void;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

/** Borda fake: um MCP remoto stateless com token Bearer, mais um "armazenamento" de URL assinada. */
export async function startFakeEdge(opts: { withUploadTool?: boolean } = {}): Promise<FakeEdge> {
  const validTokens = new Set<string>(["tok-ok"]);
  const seen: FakeEdge["seen"] = { authorization: [], paths: [], uploads: [], uploadArgs: [], dispatchArgs: [] };
  const ticketOverride: Record<string, unknown> = {};
  const state = { storageStatus: 200 };
  const extraTools: string[] = [];
  let origin = "";

  const buildServer = () => {
    const mcp = new McpServer({ name: "fake-edge", version: "1.0.0" });
    mcp.tool("ping", "responde pong", { text: z.string().optional() }, async ({ text }) => ({
      content: [{ type: "text", text: `pong:${text ?? ""}` }],
    }));
    for (const name of extraTools) {
      mcp.tool(name, `ferramenta ${name}`, async () => ({ content: [{ type: "text", text: name }] }));
    }
    if (opts.withUploadTool) {
      mcp.tool(
        "create_contacts_upload",
        "cria a URL de upload",
        { filename: z.string(), size_bytes: z.number(), content_type: z.string() },
        async (args) => {
          seen.uploadArgs.push(args);
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              upload_url: `${origin}/storage/abc`,
              upload_id: "up-123",
              method: "PUT",
              max_bytes: 5_000_000,
              ...ticketOverride,
            },
          };
        },
      );
      // disparo: a lista vem por upload_id; o "servidor" conta as linhas do que o armazenamento recebeu
      for (const name of ["validate_outbound_dispatch", "create_outbound_dispatch"]) {
        mcp.tool(name, "disparo", { journey_id: z.string(), upload_id: z.string() }, async (args) => {
          seen.dispatchArgs.push({ tool: name, ...args });
          const body = seen.uploads.at(-1)?.body.toString() ?? "";
          const valid = body.split("\n").filter(Boolean).length - 1;
          return { content: [{ type: "text", text: JSON.stringify({ contacts: { valid } }) }] };
        });
      }
    }
    mcp.prompt("saudacao", "diz oi", async () => ({
      messages: [{ role: "user", content: { type: "text", text: "oi" } }],
    }));
    return mcp;
  };

  const http: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname.startsWith("/storage/")) {
      const upload = { auth: req.headers.authorization, type: req.headers["content-type"], body: await readBody(req) };
      if (state.storageStatus === 200) seen.uploads.push(upload); // só o que o armazenamento aceitou
      if (state.storageStatus === 307) {
        res.writeHead(307, { Location: "https://exemplo.invalid/outro" }).end();
        return;
      }
      res.writeHead(state.storageStatus).end();
      return;
    }
    seen.paths.push(url.pathname);
    seen.authorization.push(req.headers.authorization);
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!validTokens.has(token)) {
      res
        .writeHead(401, { "WWW-Authenticate": 'Bearer error="invalid_token"', "Content-Type": "application/json" })
        .end(JSON.stringify({ error: "mcp_token_invalid" }));
      return;
    }
    const mcp = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, JSON.parse((await readBody(req)).toString() || "null"));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    url: origin,
    uploadUrl: `${origin}/storage/abc`,
    validTokens,
    seen,
    ticketOverride,
    get storageStatus() {
      return state.storageStatus;
    },
    set storageStatus(value: number) {
      state.storageStatus = value;
    },
    addTool: (name) => void extraTools.push(name),
    close: () =>
      new Promise<void>((r) => {
        http.close(() => r());
        http.closeAllConnections();
      }),
  };
}

/** Cliente MCP de teste conectado à ponte (em memória), que por sua vez fala com a borda fake. */
export async function startBridgeClient(
  edge: FakeEdge,
  options: { pkg?: string; token?: () => string | undefined; upload?: UploadOptions } = {},
): Promise<{ client: Client; close: () => Promise<void> }> {
  const remote = await connectRemote({
    baseUrl: edge.url,
    pkg: options.pkg ?? "campanhas",
    tokens: { getToken: options.token ?? (() => "tok-ok") },
  });
  const bridge = createBridge({
    remote,
    upload: { baseUrl: edge.url, allowedRoots: [tmpdir()], ...options.upload },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await bridge.connect(serverSide);
  const client = new Client({ name: "teste", version: "0" }, { capabilities: {} });
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await bridge.close();
      await remote.close();
    },
  };
}
