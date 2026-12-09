import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");

// LIC-3933: nothing that is submitted to a directory (the registry's server.json, the Claude extension's manifest,
// the plugin, the README the extension ships) may offer the voice package: the Claude directory bans AI-generated
// audio and ChatGPT bans telemarketing. The package is installed by hand.
describe("directory listings do not offer the voice package", () => {
  it("server.json: the package choices, their text and the remote address leave voice out", () => {
    const listing = JSON.parse(read("server.json"));
    const argument = listing.packages[0].packageArguments[0];
    expect(argument.choices).not.toContain("voice");
    expect(argument.choices).toContain("campaigns");
    expect(argument.description).not.toMatch(/voice/i);
    expect(listing.remotes.map((r: { url: string }) => r.url)).toEqual([
      "https://mcp.lab019.ai/",
    ]);
  });

  it("the extension manifest, the plugin, its MCP config and the README carry no voice address or choice", () => {
    for (const file of [
      "manifest.json",
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
      ".mcp.json",
    ]) {
      expect(read(file), file).not.toMatch(/voice|voz/i);
    }
    for (const file of ["README.md", "README.pt-BR.md"]) {
      expect(read(file), file).not.toMatch(/mcp\.lab019\.ai\/voice|`voice`/);
      expect(read(file), file).not.toMatch(
        /generate_image|edit_image|list_image_models/,
      );
    }
  });
});
