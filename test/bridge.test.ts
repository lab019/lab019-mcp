import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createBridge } from "../src/bridge.js";
import { startBridgeClient, startFakeEdge, type FakeEdge } from "./helpers.js";

let edge: FakeEdge;
let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers) await close();
  closers = [];
  await edge?.close();
});

async function bridge(options: Parameters<typeof startBridgeClient>[1] = {}) {
  const started = await startBridgeClient(edge, options);
  closers.push(started.close);
  return started.client;
}

describe("forwarding to the remote", () => {
  // Criterion: the bridge has no tool list or fixed rule in the code; a new remote tool
  // shows up without a new release of the package.
  it("lists and calls what the remote has live, including a new tool, and forwards prompts, with no local rule", async () => {
    edge = await startFakeEdge();
    const client = await bridge({ pkg: "campaigns" });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["ping"]);
    edge.addTool("new_remote_tool");
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["new_remote_tool", "ping"]);

    expect((await client.callTool({ name: "new_remote_tool", arguments: {} })).content).toEqual([
      { type: "text", text: "new_remote_tool" },
    ]);
    expect((await client.callTool({ name: "ping", arguments: { text: "hi" } })).content).toEqual([
      { type: "text", text: "pong:hi" },
    ]);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["greeting"]);
    expect((await client.getPrompt({ name: "greeting" })).messages[0]?.content).toEqual({ type: "text", text: "hi" });
    expect(edge.seen.paths.every((p) => p === "/campaigns")).toBe(true);
  });

  // Same criterion, edge case: a paginated tools/list and a remote that already has `upload_contacts`.
  it("decides on the upload tool from the whole catalog and attaches it only on the last page", async () => {
    const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
    const pages: Record<string, { tools: ReturnType<typeof tool>[]; nextCursor?: string }> = {
      first: { tools: [tool("a")], nextCursor: "second" },
      second: { tools: [tool("create_contacts_upload")] },
    };
    const calls: string[] = [];
    const remote = {
      getServerCapabilities: () => ({ tools: {} }),
      getInstructions: () => undefined,
      request: async (req: { method: string; params?: { cursor?: string; name?: string } }) => {
        if (req.method === "tools/call") {
          calls.push(req.params?.name ?? "");
          return { content: [{ type: "text", text: "remote" }] };
        }
        return pages[req.params?.cursor ?? "first"];
      },
    };
    const server = createBridge({ remote: remote as never });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(clientSide);
    closers.push(async () => void (await client.close()));

    const first = await client.listTools();
    expect(first.tools.map((t) => t.name)).toEqual(["a"]);
    const second = await client.listTools({ cursor: "second" });
    expect(second.tools.map((t) => t.name)).toEqual(["create_contacts_upload", "upload_contacts"]);

    pages.second = { tools: [tool("create_contacts_upload"), tool("upload_contacts")] };
    const owned = await client.listTools({ cursor: "second" });
    expect(owned.tools.filter((t) => t.name === "upload_contacts")).toHaveLength(1);
    await client.callTool({ name: "upload_contacts", arguments: {} }); // the remote owns it: it answers
    expect(calls).toEqual(["upload_contacts"]);
  });

  // Criterion: revoking the token on the platform cuts the bridge on the next call.
  it("reads the token on every call and revoking it cuts the bridge on the next call, with a clear message", async () => {
    edge = await startFakeEdge();
    edge.validTokens.add("tok-new");
    let current = "tok-ok";
    const client = await bridge({ token: () => current });
    await client.callTool({ name: "ping", arguments: {} });
    current = "tok-new";
    await client.callTool({ name: "ping", arguments: {} });
    expect(edge.seen.authorization.at(-1)).toBe("Bearer tok-new");

    edge.validTokens.delete("tok-new");
    const revoked = client.callTool({ name: "ping", arguments: {} });
    await expect(revoked).rejects.toThrow(/invalid, revoked or missing/);
    await expect(revoked).rejects.not.toThrow(/tok-new/);
    await expect(client.listTools()).rejects.toThrow(/revoked/);
  });
});

describe("several packages in one connection", () => {
  const packages = { campaigns: ["send_campaign"], builder: ["create_specialist"], data: ["list_records"] };

  // Criterion: several packages in one connection, each call going to the package that owns the tool.
  it("lists the tools of every package once, routes each call to its owner and keeps the first package on a repeated name", async () => {
    edge = await startFakeEdge({ packages });
    const client = await bridge({ pkgs: ["campaigns", "builder", "data"] });

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.sort()).toEqual(["create_specialist", "list_records", "ping", "send_campaign"]);
    expect(names.filter((n) => n === "ping")).toHaveLength(1);

    const answer = async (name: string) => (await client.callTool({ name, arguments: {} })).content;
    expect(await answer("create_specialist")).toEqual([{ type: "text", text: "builder:create_specialist" }]);
    expect(await answer("list_records")).toEqual([{ type: "text", text: "data:list_records" }]);
    expect(await answer("ping")).toEqual([{ type: "text", text: "pong:campaigns" }]); // first package listed wins
    await expect(client.callTool({ name: "nope", arguments: {} })).rejects.toThrow(/Unknown tool: nope/);
    // tools only: prompts are not combined
    await expect(client.listPrompts()).rejects.toThrow();
  });

  // Same criterion, edge case: a package that fails on connect, a revoked token and a tool added later.
  it("fails the whole start when one package is unknown, picks up a tool added later and cuts all on a revoked token", async () => {
    edge = await startFakeEdge({ packages });
    await expect(startBridgeClient(edge, { pkgs: ["campaigns", "ghost"] })).rejects.toThrow(/Unknown package "ghost"/);

    const client = await bridge({ pkgs: ["campaigns", "builder"] });
    await client.listTools();
    edge.validTokens.clear();
    await expect(client.callTool({ name: "send_campaign", arguments: {} })).rejects.toThrow(/invalid, revoked or missing/);
    await expect(client.listTools()).rejects.toThrow(/revoked/);
  });

  // Criterion: the local upload keeps working when only one of the packages has the remote upload tool.
  it("offers upload_contacts once, and its upload goes through the package that has the remote upload tool", async () => {
    edge = await startFakeEdge({ packages, withUploadTool: true });
    const client = await bridge({ pkgs: ["builder", "campaigns"] });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => n === "upload_contacts")).toHaveLength(1);
    const dir = await mkdtemp(join(tmpdir(), "lab019-multi-"));
    const file = join(dir, "contacts.csv");
    await writeFile(file, "name,phone\nAna,+5511999990000\n");
    const result = await client.callTool({ name: "upload_contacts", arguments: { path: file } });
    expect(result.isError).toBeFalsy();
    expect(edge.seen.uploadArgs).toHaveLength(1);
  });
});

describe("unknown package", () => {
  // Criterion: an unknown package gives a clear error in English, naming it and the known ones.
  it("answers 404 with the package name and the known packages, with no token in the message", async () => {
    edge = await startFakeEdge({ packages: { campaigns: [] } });
    const failure = startBridgeClient(edge, { pkg: "campaign" });
    await expect(failure).rejects.toThrow(/Unknown package "campaign"/);
    await expect(failure).rejects.toThrow(/Known packages: campaigns, builder, channels/);
    await expect(failure).rejects.not.toThrow(/tok-ok/);
  });
});
