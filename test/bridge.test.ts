import { afterEach, describe, expect, it } from "vitest";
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
  it("lista as ferramentas do remoto e ferramenta nova aparece sem reiniciar a ponte", async () => {
    edge = await startFakeEdge();
    const client = await bridge();
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["ping"]);
    edge.addTool("nova_do_remoto");
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["nova_do_remoto", "ping"]);
  });

  it("encaminha a chamada com o token e o caminho do pacote, sem nenhuma regra local", async () => {
    edge = await startFakeEdge();
    const client = await bridge({ pkg: "campanhas" });
    const result = await client.callTool({ name: "ping", arguments: { text: "oi" } });
    expect(result.content).toEqual([{ type: "text", text: "pong:oi" }]);
    expect(edge.seen.paths.every((p) => p === "/campanhas")).toBe(true);
    expect(new Set(edge.seen.authorization)).toEqual(new Set(["Bearer tok-ok"]));
  });

  it("repassa prompts do remoto", async () => {
    edge = await startFakeEdge();
    const client = await bridge();
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["saudacao"]);
    const prompt = await client.getPrompt({ name: "saudacao" });
    expect(prompt.messages[0]?.content).toEqual({ type: "text", text: "oi" });
  });

  it("revogar o token no remoto corta a ponte na chamada seguinte", async () => {
    edge = await startFakeEdge();
    const client = await bridge();
    await client.callTool({ name: "ping", arguments: {} });
    edge.validTokens.delete("tok-ok");
    await expect(client.callTool({ name: "ping", arguments: {} })).rejects.toThrow(/401|invalid_token|Unauthorized/i);
    await expect(client.listTools()).rejects.toThrow();
  });

  it("lê o token a cada chamada: troca de LAB019_TOKEN vale sem reiniciar", async () => {
    edge = await startFakeEdge();
    edge.validTokens.add("tok-novo");
    let current = "tok-ok";
    const client = await bridge({ token: () => current });
    await client.callTool({ name: "ping", arguments: {} });
    current = "tok-novo";
    await client.callTool({ name: "ping", arguments: {} });
    expect(edge.seen.authorization.at(-1)).toBe("Bearer tok-novo");
  });

  it("sem token não conecta e o erro não vaza valor nenhum", async () => {
    edge = await startFakeEdge();
    await expect(startBridgeClient(edge, { token: () => undefined })).rejects.toThrow(/LAB019_TOKEN/);
  });

  it("rejeita nome de pacote que tente sair do caminho", async () => {
    edge = await startFakeEdge();
    await expect(startBridgeClient(edge, { pkg: "../admin" })).rejects.toThrow(/pacote inválido/);
  });
});
