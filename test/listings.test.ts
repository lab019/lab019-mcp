import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");

// LIC-3933: the voice package is installed by hand. The Claude directory bans AI-generated audio and ChatGPT bans
// telemarketing, so nothing that is submitted to a directory (the registry's server.json, the Claude extension's
// manifest, the plugin) may offer it. The bridge itself still forwards it when the person names it.
describe("directory listings do not offer the voice package", () => {
  it("server.json: the package choices, their text and the remote address leave voice out", () => {
    const listing = JSON.parse(read("server.json"));
    const argument = listing.packages[0].packageArguments[0];
    expect(argument.choices).not.toContain("voice");
    expect(argument.choices).toContain("campaigns");
    expect(argument.description).not.toMatch(/voice/i);
    expect(listing.remotes.map((r: { url: string }) => r.url)).toEqual(["https://mcp.lab019.ai/"]);
  });

  it("manifest.json (Claude extension) does not name voice", () => {
    expect(read("manifest.json")).not.toMatch(/voice|voz/i);
  });

  it("the plugin and its MCP config carry no voice address", () => {
    for (const file of [".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".mcp.json"]) {
      expect(read(file), file).not.toMatch(/\/voice\b|\/voz\b/i);
    }
  });

  it("the bridge still accepts voice when named", () => {
    expect(read("src/remote.ts")).toMatch(/"voice"/);
  });
});
