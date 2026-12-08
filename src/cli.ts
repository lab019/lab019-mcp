#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envTokenProvider } from "./auth.js";
import { createBridge } from "./bridge.js";
import { combineRemotes } from "./combine.js";
import { connectRemote, DEFAULT_BASE_URL, KNOWN_PACKAGES, PackageNotGrantedError, parsePackages } from "./remote.js";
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
  // A package the token does not grant is left out with a warning when others connected; any other
  // failure (unknown package, no token, network) stops the start, so a typo never goes unnoticed.
  const fatal = connected.find((result) => result.status === "rejected" && !(result.reason instanceof PackageNotGrantedError));
  const live = connected.flatMap((result, index) =>
    result.status === "fulfilled" ? [{ name: packages[index] as string, remote: result.value }] : [],
  );
  if (fatal || live.length === 0) {
    for (const entry of live) await entry.remote.close().catch(() => undefined);
    throw ((fatal ?? connected[0]) as PromiseRejectedResult).reason;
  }
  for (const result of connected) {
    if (result.status === "rejected") process.stderr.write(`lab019-mcp: ${(result.reason as Error).message} Left out.\n`);
  }
  const remotes = live.map((entry) => entry.remote);
  const remote = live.length === 1 ? (remotes[0] as (typeof remotes)[number]) : combineRemotes(live);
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
