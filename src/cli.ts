#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envTokenProvider } from "./auth.js";
import { createBridge } from "./bridge.js";
import { connectRemote, DEFAULT_BASE_URL } from "./remote.js";
import { uploadHostsFromEnv } from "./upload.js";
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
  if (new URL(baseUrl).hostname !== new URL(DEFAULT_BASE_URL).hostname) {
    process.stderr.write(`lab019-mcp: aviso: usando o servidor ${new URL(baseUrl).host}, não o padrão do Lab019.\n`);
  }
  const remote = await connectRemote({ baseUrl, pkg, tokens: envTokenProvider() });
  const server = createBridge({ remote, upload: { baseUrl, allowedHosts: uploadHostsFromEnv() } });
  await server.connect(new StdioServerTransport());
  let closing = false;
  remote.onclose = () => {
    if (closing) return;
    // conexão com o Lab019 perdida: sai com erro para o cliente MCP relançar a ponte
    process.stderr.write("lab019-mcp: a conexão com o Lab019 foi encerrada.\n");
    process.exit(1);
  };
  remote.onerror = (error) => process.stderr.write(`lab019-mcp: ${error.message}\n`);
  const shutdown = async () => {
    closing = true;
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
