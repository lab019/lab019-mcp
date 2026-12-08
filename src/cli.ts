#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envTokenProvider } from "./auth.js";
import { createBridge } from "./bridge.js";
import { combineRemotes } from "./combine.js";
import { connectRemote, DEFAULT_BASE_URL, KNOWN_PACKAGES, parsePackages } from "./remote.js";
import { uploadHostsFromEnv } from "./upload.js";
import { VERSION } from "./version.js";

const USAGE = `lab019-mcp ${VERSION}

Usage: npx lab019-mcp <package> [<package>...]

Forwards Lab019 tool packages (https://mcp.lab019.ai/<package>) to stdio MCP clients.
Packages: ${KNOWN_PACKAGES.join(", ")}.
Several packages (space or comma separated) share one connection: their tools appear together.
Login: set LAB019_TOKEN to your personal token. LAB019_MCP_URL switches the server (local tests).`;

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
  const packages = parsePackages(args);
  if (packages.length === 0) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const baseUrl = process.env.LAB019_MCP_URL?.trim() || DEFAULT_BASE_URL;
  if (new URL(baseUrl).hostname !== new URL(DEFAULT_BASE_URL).hostname) {
    process.stderr.write(`lab019-mcp: warning: using server ${new URL(baseUrl).host}, not the Lab019 default.\n`);
  }
  const tokens = envTokenProvider();
  const connected = await Promise.allSettled(packages.map((pkg) => connectRemote({ baseUrl, pkg, tokens })));
  const failed = connected.find((result) => result.status === "rejected");
  if (failed) {
    for (const result of connected) if (result.status === "fulfilled") await result.value.close().catch(() => undefined);
    throw (failed as PromiseRejectedResult).reason;
  }
  const remotes = connected.map((result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof connectRemote>>>).value);
  const remote = remotes.length === 1 ? (remotes[0] as (typeof remotes)[number]) : combineRemotes(remotes);
  const server = createBridge({ remote, upload: { baseUrl, allowedHosts: uploadHostsFromEnv() } });
  await server.connect(new StdioServerTransport());
  let closing = false;
  for (const each of remotes) {
    each.onclose = () => {
      if (closing) return;
      // connection to Lab019 lost: exit with an error so the MCP client relaunches the bridge
      process.stderr.write("lab019-mcp: the connection to Lab019 was closed.\n");
      process.exit(1);
    };
    each.onerror = (error) => process.stderr.write(`lab019-mcp: ${error.message}\n`);
  }
  const shutdown = async () => {
    closing = true;
    await server.close().catch(() => undefined);
    await Promise.all(remotes.map((each) => each.close().catch(() => undefined)));
    process.exit(0);
  };
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  // stdout is the protocol channel; diagnostics go to stderr only, never token values.
  process.stderr.write(`lab019-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
