#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envTokenProvider } from "./auth.js";
import { createBridge } from "./bridge.js";
import { connectRemote, DEFAULT_BASE_URL } from "./remote.js";
import { VERSION } from "./version.js";

const USAGE = `lab019-mcp ${VERSION}

Uso: npx lab019-mcp <pacote>

Repassa o pacote de ferramentas do Lab019 (https://mcp.lab019.ai/<pacote>) para clientes MCP stdio.
Login: defina LAB019_TOKEN com o token pessoal. LAB019_MCP_URL troca o servidor (testes locais).`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(args.length === 0 ? 2 : 0);
  }
  if (args.includes("--version")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const pkg = args[0] as string;
  const baseUrl = process.env.LAB019_MCP_URL?.trim() || DEFAULT_BASE_URL;
  const remote = await connectRemote({ baseUrl, pkg, tokens: envTokenProvider() });
  const server = createBridge({ remote });
  await server.connect(new StdioServerTransport());
  const shutdown = async () => {
    await server.close().catch(() => undefined);
    await remote.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  // stdout é o canal do protocolo; diagnósticos só em stderr, sem valores de token.
  process.stderr.write(`lab019-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
