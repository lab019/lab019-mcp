import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeEdge, type FakeEdge } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let edge: FakeEdge;
afterEach(async () => edge?.close());

function spawn(token: string | undefined, pkg = "campanhas", url?: string) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", LAB019_MCP_URL: url ?? edge.url };
  if (token) env.LAB019_TOKEN = token;
  return new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", CLI, pkg],
    env,
    stderr: "pipe",
  });
}

async function stderrOf(transport: StdioClientTransport): Promise<string> {
  return new Promise<string>((resolve) => {
    let out = "";
    transport.stderr?.on("data", (c: Buffer) => (out += c.toString()));
    transport.stderr?.on("end", () => resolve(out));
    transport.stderr?.on("close", () => resolve(out));
  });
}

describe("cli stdio", () => {
  // Critério: o .mcpb (o mesmo comando stdio) faz login e lista as ferramentas iguais às do remoto.
  it("é um servidor MCP stdio que faz login com LAB019_TOKEN e lista e chama o que o remoto tem", async () => {
    edge = await startFakeEdge({ withUploadTool: true });
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(spawn("tok-ok"));
    const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => n !== "upload_contacts");
    expect(names.sort()).toEqual(
      ["create_contacts_upload", "create_outbound_dispatch", "ping", "validate_outbound_dispatch"].sort(),
    );
    expect((await client.callTool({ name: "ping", arguments: { text: "x" } })).content).toEqual([
      { type: "text", text: "pong:x" },
    ]);
    await client.close();
  }, 30_000);

  // Mesmo critério, caso de borda: sem login, pacote inválido e servidor http fora do localhost.
  it("sem token, com pacote inválido ou servidor http remoto termina com erro claro no stderr", async () => {
    edge = await startFakeEdge();
    const cases: [string | undefined, string, string | undefined, RegExp][] = [
      [undefined, "campanhas", undefined, /LAB019_TOKEN/],
      ["tok-ok", "../admin", undefined, /pacote inválido/],
      ["tok-ok", "campanhas", "http://exemplo.com", /https/],
    ];
    for (const [token, pkg, url, pattern] of cases) {
      const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
      const transport = spawn(token, pkg, url);
      const err = stderrOf(transport);
      await expect(client.connect(transport)).rejects.toThrow();
      expect(await err).toMatch(pattern);
      expect(await err).not.toContain("tok-ok");
    }
  }, 60_000);
});
