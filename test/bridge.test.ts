import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createBridge } from "../src/bridge.js";
import { combineRemotes } from "../src/combine.js";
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
    await expect(revoked).rejects.toThrow(/invalid, revoked or expired/);
    await expect(revoked).rejects.not.toThrow(/tok-new/);
    await expect(client.listTools()).rejects.toThrow(/revoked/);
  });
});

describe("packages", () => {
  const packages = { campaigns: ["send_campaign"], builder: ["create_specialist"], data: ["list_records"] };

  // Criterion: `npx lab019-mcp <slug>` works with any package the server assembles (alone or several together)
  // and an unknown package fails with a clear error in English. Edge cases in the same flow: a repeated tool
  // name, a tool unknown to every package, a package that fails on connect, upload with several packages
  // and a revoked token.
  it("serves several packages (routing, repeated name, upload), fails clearly on an unknown package and cuts all on a revoked token", async () => {
    edge = await startFakeEdge({ packages, withUploadTool: true });
    const client = await bridge({ pkgs: ["builder", "campaigns", "data"] });

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.sort()).toEqual([
      "create_contacts_upload",
      "create_outbound_dispatch",
      "create_specialist",
      "list_records",
      "ping",
      "send_campaign",
      "upload_contacts",
      "validate_outbound_dispatch",
    ]);
    expect(names.filter((n) => n === "ping" || n === "upload_contacts")).toHaveLength(2); // once each

    const answer = async (name: string) => (await client.callTool({ name, arguments: {} })).content;
    expect(await answer("create_specialist")).toEqual([{ type: "text", text: "builder:create_specialist" }]);
    expect(await answer("send_campaign")).toEqual([{ type: "text", text: "campaigns:send_campaign" }]);
    expect(await answer("ping")).toEqual([{ type: "text", text: "pong:builder" }]); // first package listed wins
    await expect(client.callTool({ name: "nope", arguments: {} })).rejects.toThrow(/Unknown tool: nope/);
    await expect(client.listPrompts()).rejects.toThrow(); // tools only: prompts are not combined

    const dir = await mkdtemp(join(tmpdir(), "lab019-multi-"));
    const file = join(dir, "contacts.csv");
    await writeFile(file, "name,phone\nAna,+5511999990000\n");
    const uploaded = await client.callTool({ name: "upload_contacts", arguments: { path: file } });
    expect(uploaded.isError).toBeFalsy(); // went through the only package that has the remote upload tool
    expect(edge.seen.uploadArgs).toHaveLength(1);

    // unknown package: the name and the known packages, in English, with no token
    const unknown = startBridgeClient(edge, { pkgs: ["campaigns", "campaign"] });
    await expect(unknown).rejects.toThrow(/Unknown package "campaign"/);
    await expect(unknown).rejects.toThrow(/Known packages: campaigns, builder, channels/);
    await expect(unknown).rejects.not.toThrow(/tok-ok/);

    edge.validTokens.clear();
    await expect(client.callTool({ name: "send_campaign", arguments: {} })).rejects.toThrow(/invalid, revoked or expired/);
    await expect(client.listTools()).rejects.toThrow(/revoked/);
  });
});

describe("robustness with several packages", () => {
  const packages = { campaigns: ["send_campaign"], builder: ["create_specialist"], data: ["list_records"] };

  // Criterion: a package that fails to list does not take the others down: it is left out, with a warning on stderr.
  it("leaves out a package that fails to list, warns once per failure, brings it back, and fails only when all fail", async () => {
    edge = await startFakeEdge({ packages });
    const warnings: string[] = [];
    const client = await bridge({ pkgs: ["campaigns", "builder", "data"], combine: { warn: (m) => void warnings.push(m) } });
    const tools = async () => (await client.listTools()).tools.map((t) => t.name).sort();
    expect(await tools()).toEqual(["create_specialist", "list_records", "ping", "send_campaign"]);

    edge.failing.add("builder");
    expect(await tools()).toEqual(["list_records", "ping", "send_campaign"]);
    expect(await tools()).toEqual(["list_records", "ping", "send_campaign"]);
    expect(warnings).toHaveLength(1); // once per failure streak
    expect(warnings[0]).toMatch(/package "builder" is unavailable and was left out/);
    expect((await client.callTool({ name: "send_campaign", arguments: {} })).content).toEqual([
      { type: "text", text: "campaigns:send_campaign" },
    ]);

    edge.failing.delete("builder");
    expect(await tools()).toContain("create_specialist");
    edge.failing.add("builder");
    await tools();
    expect(warnings).toHaveLength(2); // a new streak warns again

    for (const name of Object.keys(packages)) edge.failing.add(name);
    await expect(client.listTools()).rejects.toThrow();
  });

  // Criterion: an invented tool name does not relist every package each time.
  it("refreshes the lists for an unknown tool name at most once per cooldown", async () => {
    let clock = 0;
    const requests: Record<string, number> = { a: 0, b: 0 };
    const fake = (name: string, tools: string[]) =>
      ({
        getInstructions: () => undefined,
        getServerCapabilities: () => ({ tools: {} }),
        request: async (req: { method: string }) => {
          if (req.method === "tools/list") {
            requests[name] = (requests[name] ?? 0) + 1;
            return { tools: tools.map((t) => ({ name: t, inputSchema: { type: "object" as const } })) };
          }
          return { content: [{ type: "text", text: name }] };
        },
      }) as never;
    const bTools = ["from_b"];
    const remote = combineRemotes(
      [
        { name: "a", remote: fake("a", ["from_a"]) },
        { name: "b", remote: fake("b", bTools) },
      ],
      { now: () => clock, refreshCooldownMs: 30_000 },
    );
    await remote.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
    expect(requests).toEqual({ a: 1, b: 1 });
    for (let i = 0; i < 5; i++) {
      await expect(
        remote.request({ method: "tools/call", params: { name: `invented_${i}` } }, CallToolResultSchema),
      ).rejects.toThrow(/Unknown tool/);
    }
    expect(requests).toEqual({ a: 1, b: 1 }); // no relist inside the cooldown

    bTools.push("added_later");
    clock = 31_000;
    const late = await remote.request({ method: "tools/call", params: { name: "added_later" } }, CallToolResultSchema);
    expect(late.content).toEqual([{ type: "text", text: "b" }]);
    expect(requests).toEqual({ a: 2, b: 2 }); // one refresh after the cooldown found it
  });

  // Criterion: a package the token does not grant fails with a clear message in English.
  it("answers 403 with a clear message naming the package, with no token", async () => {
    edge = await startFakeEdge({ packages: { campaigns: [], account: [] }, forbidden: ["account"] });
    const failure = startBridgeClient(edge, { pkg: "account" });
    await expect(failure).rejects.toThrow(/token does not grant package "account" \(HTTP 403\)/);
    await expect(failure).rejects.not.toThrow(/tok-ok/);
  });
});

