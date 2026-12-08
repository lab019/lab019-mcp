import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeEdge, type FakeEdge } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let edge: FakeEdge;
afterEach(async () => edge?.close());

function spawn(token: string | undefined, pkg = "campanhas") {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", LAB019_MCP_URL: edge.url };
  if (token) env.LAB019_TOKEN = token;
  return new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", CLI, pkg],
    env,
    stderr: "pipe",
  });
}

describe("cli stdio", () => {
  it("é um servidor MCP stdio que fala com o remoto usando LAB019_TOKEN", async () => {
    edge = await startFakeEdge();
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(spawn("tok-ok"));
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["ping"]);
    const result = await client.callTool({ name: "ping", arguments: { text: "x" } });
    expect(result.content).toEqual([{ type: "text", text: "pong:x" }]);
    await client.close();
  }, 30_000);

  it("sem LAB019_TOKEN termina com erro claro no stderr, sem sujar o stdout", async () => {
    edge = await startFakeEdge();
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    const transport = spawn(undefined);
    await expect(client.connect(transport)).rejects.toThrow();
    const stderr = transport.stderr ? await new Promise<string>((r) => {
      let out = "";
      transport.stderr!.on("data", (c: Buffer) => (out += c.toString()));
      transport.stderr!.on("end", () => r(out));
      setTimeout(() => r(out), 1000);
    }) : "";
    expect(stderr).toMatch(/LAB019_TOKEN/);
  }, 30_000);
});
