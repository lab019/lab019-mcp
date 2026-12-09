import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeEdge, type FakeEdge } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let edge: FakeEdge;
afterEach(async () => edge?.close());

function spawn(token: string | undefined, pkg = "campaigns", url?: string) {
  // hermetic: never the developer's keychain or config folder
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    LAB019_MCP_URL: url ?? edge.url,
    LAB019_CREDENTIALS: "file",
    LAB019_CONFIG_DIR: tmpdir(),
    HOME: tmpdir(),
  };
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
  // Criterion: the .mcpb (the same stdio command) signs in and lists the same tools as the remote.
  it("is a stdio MCP server that signs in with LAB019_TOKEN and lists and calls what the remote has", async () => {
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

  // Same criterion, edge case: no login, an invalid package and an http server outside localhost.
  it("without a token, with an invalid package or a remote http server it exits with a clear error on stderr", async () => {
    edge = await startFakeEdge();
    const cases: [string | undefined, string, string | undefined, RegExp][] = [
      [undefined, "campaigns", undefined, /LAB019_TOKEN/],
      ["tok-ok", "../admin", undefined, /Invalid package name/],
      ["tok-ok", "campaigns", "http://example.com", /https/],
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

  // Criterion: `npx lab019-mcp <slug>` works with any package the server assembles, alone or several together,
  // and an unknown package fails with a clear error in English.
  it("serves several packages from `a,b`, and an unknown package exits with a clear error", async () => {
    edge = await startFakeEdge({ packages: { campaigns: ["send_campaign"], builder: ["create_specialist"] } });
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(spawn("tok-ok", "campaigns,builder"));
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["create_specialist", "ping", "send_campaign"]);
    expect((await client.callTool({ name: "create_specialist", arguments: {} })).content).toEqual([
      { type: "text", text: "builder:create_specialist" },
    ]);
    await client.close();

    const lost = new Client({ name: "t", version: "0" }, { capabilities: {} });
    const transport = spawn("tok-ok", "campaigns,ghost");
    const err = stderrOf(transport);
    await expect(lost.connect(transport)).rejects.toThrow();
    expect(await err).toMatch(/Unknown package "ghost".*Known packages: campaigns, builder/);
    expect(await err).not.toContain("tok-ok");
  }, 60_000);

  // Criterion: a package the token does not grant fails with a clear message; among several, the others still serve.
  it("exits with the 403 message for a single package and leaves the package out, with a warning, among several", async () => {
    edge = await startFakeEdge({ packages: { campaigns: ["send_campaign"], account: ["list_members"] }, forbidden: ["account"] });
    const alone = new Client({ name: "t", version: "0" }, { capabilities: {} });
    const aloneTransport = spawn("tok-ok", "account");
    const aloneErr = stderrOf(aloneTransport);
    await expect(alone.connect(aloneTransport)).rejects.toThrow();
    expect(await aloneErr).toMatch(/token does not grant package "account" \(HTTP 403\)/);

    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    const transport = spawn("tok-ok", "campaigns,account");
    const err = stderrOf(transport);
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["ping", "send_campaign"]);
    await client.close();
    expect(await err).toMatch(/token does not grant package "account".*Left out/);
    expect(await err).not.toContain("tok-ok");
  }, 60_000);
});

