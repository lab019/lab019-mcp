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
  /** accepted tokens; removing one simulates revocation */
  validTokens: Set<string>;
  seen: {
    authorization: (string | undefined)[];
    paths: string[];
    uploads: { auth?: string; type?: string; body: Buffer }[];
    /** arguments received by `create_contacts_upload` */
    uploadArgs: Record<string, unknown>[];
    /** arguments received by the dispatch tools */
    dispatchArgs: Record<string, unknown>[];
  };
  /** fields that override the ticket returned by `create_contacts_upload` (hostile-response tests) */
  ticketOverride: Record<string, unknown>;
  /** HTTP status of the "storage" (default 200); 307 redirects to another host */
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

/** Fake edge: a stateless remote MCP with a Bearer token, plus a signed-URL "storage". */
export async function startFakeEdge(opts: { withUploadTool?: boolean } = {}): Promise<FakeEdge> {
  const validTokens = new Set<string>(["tok-ok"]);
  const seen: FakeEdge["seen"] = { authorization: [], paths: [], uploads: [], uploadArgs: [], dispatchArgs: [] };
  const ticketOverride: Record<string, unknown> = {};
  const state = { storageStatus: 200 };
  const extraTools: string[] = [];
  let origin = "";

  const buildServer = () => {
    const mcp = new McpServer({ name: "fake-edge", version: "1.0.0" });
    mcp.tool("ping", "replies pong", { text: z.string().optional() }, async ({ text }) => ({
      content: [{ type: "text", text: `pong:${text ?? ""}` }],
    }));
    for (const name of extraTools) {
      mcp.tool(name, `tool ${name}`, async () => ({ content: [{ type: "text", text: name }] }));
    }
    if (opts.withUploadTool) {
      mcp.tool(
        "create_contacts_upload",
        "creates the upload URL",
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
      // dispatch: the list comes by upload_id; the "server" counts the rows of what the storage received
      for (const name of ["validate_outbound_dispatch", "create_outbound_dispatch"]) {
        mcp.tool(name, "dispatch", { journey_id: z.string(), upload_id: z.string() }, async (args) => {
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
      if (state.storageStatus === 200) seen.uploads.push(upload); // only what the storage accepted
      if (state.storageStatus === 307) {
        res.writeHead(307, { Location: "https://example.invalid/other" }).end();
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

/** Test MCP client connected to the bridge (in memory), which in turn talks to the fake edge. */
export async function startBridgeClient(
  edge: FakeEdge,
  options: { pkg?: string; token?: () => string | undefined; upload?: UploadOptions } = {},
): Promise<{ client: Client; close: () => Promise<void> }> {
  const remote = await connectRemote({
    baseUrl: edge.url,
    pkg: options.pkg ?? "campaigns",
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
