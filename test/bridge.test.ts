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

describe("repasse ao remoto", () => {
  // Critério: a ponte não tem nenhuma lista de ferramentas nem regra fixa no código; ferramenta nova no remoto
  // aparece sem nova versão do pacote.
  it("lista e chama ao vivo o que o remoto tem, inclusive ferramenta nova, e repassa prompts, sem regra local", async () => {
    edge = await startFakeEdge();
    const client = await bridge({ pkg: "campanhas" });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["ping"]);
    edge.addTool("nova_do_remoto");
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["nova_do_remoto", "ping"]);

    expect((await client.callTool({ name: "nova_do_remoto", arguments: {} })).content).toEqual([
      { type: "text", text: "nova_do_remoto" },
    ]);
    expect((await client.callTool({ name: "ping", arguments: { text: "oi" } })).content).toEqual([
      { type: "text", text: "pong:oi" },
    ]);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["saudacao"]);
    expect((await client.getPrompt({ name: "saudacao" })).messages[0]?.content).toEqual({ type: "text", text: "oi" });
    expect(edge.seen.paths.every((p) => p === "/campanhas")).toBe(true);
  });

  // Mesmo critério, caso de borda: tools/list paginado e remoto que já tem `upload_contacts`.
  it("decide a ferramenta de upload pelo catálogo inteiro e a anexa só na última página", async () => {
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
          return { content: [{ type: "text", text: "remoto" }] };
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
    await client.callTool({ name: "upload_contacts", arguments: {} }); // o remoto é dono: ele atende
    expect(calls).toEqual(["upload_contacts"]);
  });

  // Critério: revogar o token na plataforma corta a ponte na chamada seguinte.
  it("lê o token a cada chamada e revogar o token corta a ponte na chamada seguinte, com mensagem clara", async () => {
    edge = await startFakeEdge();
    edge.validTokens.add("tok-novo");
    let current = "tok-ok";
    const client = await bridge({ token: () => current });
    await client.callTool({ name: "ping", arguments: {} });
    current = "tok-novo";
    await client.callTool({ name: "ping", arguments: {} });
    expect(edge.seen.authorization.at(-1)).toBe("Bearer tok-novo");

    edge.validTokens.delete("tok-novo");
    const revoked = client.callTool({ name: "ping", arguments: {} });
    await expect(revoked).rejects.toThrow(/inválido, revogado ou ausente/);
    await expect(revoked).rejects.not.toThrow(/tok-novo/);
    await expect(client.listTools()).rejects.toThrow(/revogado/);
  });
});
