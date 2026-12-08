import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function tempFile(name: string, content: string | Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lab019-mcp-"));
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

function text(result: object): string {
  return ((result as { content?: { text: string }[] }).content ?? [])[0]?.text ?? "";
}

describe("upload_contacts", () => {
  it("só aparece quando o remoto oferece a ferramenta que cria a URL de upload", async () => {
    edge = await startFakeEdge({ withUploadTool: false });
    expect((await (await bridge()).listTools()).tools.map((t) => t.name)).not.toContain("upload_contacts");
    await Promise.all(closers.splice(0).map((c) => c()));
    await edge.close();
    edge = await startFakeEdge({ withUploadTool: true });
    expect((await (await bridge()).listTools()).tools.map((t) => t.name)).toContain("upload_contacts");
  });

  it("sobe uma planilha de 10 mil linhas por URL assinada, sem token e sem o conteúdo no resultado", async () => {
    edge = await startFakeEdge({ withUploadTool: true });
    const client = await bridge();
    const rows = ["nome,telefone"];
    for (let i = 0; i < 10_000; i++) rows.push(`Pessoa ${i},+55119${String(10_000_000 + i)}`);
    const csv = rows.join("\n");
    const path = await tempFile("contatos.csv", csv);

    const result = await client.callTool({ name: "upload_contacts", arguments: { caminho: path } });
    expect(result.isError).toBeFalsy();
    const out = JSON.parse(text(result));
    expect(out.upload_id).toBe("up-123");
    expect(out.bytes).toBe(Buffer.byteLength(csv));
    expect(text(result)).not.toContain("Pessoa 42");
    expect(edge.seen.uploads).toHaveLength(1);
    expect(edge.seen.uploads[0]?.body.toString()).toBe(csv);
    expect(edge.seen.uploads[0]?.type).toBe("text/csv");
    expect(edge.seen.uploads[0]?.auth).toBeUndefined();
  });

  it("aceita XLSX e recusa outras extensões, arquivo ausente, vazio e acima do limite", async () => {
    edge = await startFakeEdge({ withUploadTool: true });
    const client = await bridge({ upload: { maxBytes: 1000 } });
    const xlsx = await tempFile("lista.xlsx", Buffer.from("PK\u0003\u0004fake"));
    const ok = await client.callTool({ name: "upload_contacts", arguments: { caminho: xlsx } });
    expect(ok.isError).toBeFalsy();
    expect(edge.seen.uploads[0]?.type).toContain("spreadsheetml");

    const bad = async (caminho: string) => text(await client.callTool({ name: "upload_contacts", arguments: { caminho } }));
    expect(await bad(await tempFile("a.txt", "x"))).toMatch(/CSV|xlsx/i);
    expect(await bad("/nao/existe.csv")).toMatch(/Não encontrei/);
    expect(await bad(await tempFile("vazio.csv", ""))).toMatch(/vazio/);
    expect(await bad(await tempFile("grande.csv", "x".repeat(2000)))).toMatch(/grande demais/);
    expect(edge.seen.uploads).toHaveLength(1);
  });

  it("recusa URL de upload que não seja HTTPS (fora do localhost)", async () => {
    edge = await startFakeEdge({ withUploadTool: true });
    const client = await bridge({
      upload: { fetchImpl: async () => new Response(null, { status: 200 }) },
    });
    // o ticket do fake aponta para http://127.0.0.1 (permitido); a regra é testada direto abaixo
    const { runUploadContacts } = await import("../src/upload.js");
    const path = await tempFile("c.csv", "a,b\n1,2");
    const fakeRemote = {
      request: async () => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { upload_url: "http://exemplo.com/x", upload_id: "u" },
      }),
    };
    const result = await runUploadContacts(fakeRemote as never, { caminho: path });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/HTTPS/);
    await client.listTools();
  });
});
