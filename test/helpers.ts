import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  seen: { authorization: (string | undefined)[]; paths: string[]; uploads: { auth?: string; type?: string; body: Buffer }[] };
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
  const seen: FakeEdge["seen"] = { authorization: [], paths: [], uploads: [] };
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
        async () => ({
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            upload_url: `${origin}/storage/abc`,
            upload_id: "up-123",
            method: "PUT",
            max_bytes: 5_000_000,
          },
        }),
      );
    }
    mcp.prompt("saudacao", "diz oi", async () => ({
      messages: [{ role: "user", content: { type: "text", text: "oi" } }],
    }));
    return mcp;
  };

  const http: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname.startsWith("/storage/")) {
      seen.uploads.push({
        auth: req.headers.authorization,
        type: req.headers["content-type"],
        body: await readBody(req),
      });
      res.writeHead(200).end();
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
    addTool: (name) => void extraTools.push(name),
    close: () => new Promise<void>((r) => void http.close(() => r())),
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
  const bridge = createBridge({ remote, upload: options.upload });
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
