import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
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

async function tempFile(name: string, content: string | Buffer, dir?: string): Promise<string> {
  const base = dir ?? (await mkdtemp(join(tmpdir(), "lab019-mcp-")));
  const path = join(base, name);
  await writeFile(path, content);
  return path;
}

function text(result: object): string {
  return ((result as { content?: { text: string }[] }).content ?? [])[0]?.text ?? "";
}

async function upload(client: Awaited<ReturnType<typeof bridge>>, path: string) {
  return client.callTool({ name: "upload_contacts", arguments: { path } });
}

describe("upload_contacts", () => {
  // Criterion: a stdio-only client creates and validates a dispatch end to end.
  // Criterion: a 10,000-row spreadsheet is uploaded by upload_contacts and becomes a validated dispatch, with no content in the context.
  it("uploads 10,000 rows by signed URL and the dispatch is validated and created by upload_id, with no content in the result", async () => {
    edge = await startFakeEdge({ withUploadTool: true });
    const client = await bridge();
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("upload_contacts");
    const rows = ["name,phone"];
    for (let i = 0; i < 10_000; i++) rows.push(`Person ${i},+55119${String(10_000_000 + i)}`);
    const csv = rows.join("\n");

    const result = await upload(client, await tempFile("contacts.csv", csv));
    expect(result.isError).toBeFalsy();
    const out = JSON.parse(text(result));
    expect(out).toMatchObject({ upload_id: "up-123", file_name: "contacts.csv", bytes: Buffer.byteLength(csv) });
    expect(text(result)).not.toContain("Person 42");
    expect(edge.seen.uploadArgs).toEqual([
      { filename: "contacts.csv", size_bytes: Buffer.byteLength(csv), content_type: "text/csv" },
    ]);
    expect(edge.seen.uploads).toHaveLength(1);
    expect(edge.seen.uploads[0]?.body.toString()).toBe(csv);
    expect(edge.seen.uploads[0]?.type).toBe("text/csv");
    expect(edge.seen.uploads[0]?.auth).toBeUndefined();

    for (const name of ["validate_outbound_dispatch", "create_outbound_dispatch"]) {
      const done = await client.callTool({ name, arguments: { journey_id: "j1", upload_id: out.upload_id } });
      expect(JSON.parse(text(done))).toEqual({ contacts: { valid: 10_000 } });
    }
    expect(edge.seen.dispatchArgs.map((a) => a.upload_id)).toEqual(["up-123", "up-123"]);
  });

  // Same criterion, edge case: everything the bridge refuses before sending a byte out.
  it("refuses what it must not send: folder, type, size, symlink, host, method, redirect and network", async () => {
    edge = await startFakeEdge({ withUploadTool: true });
    const allowed = await mkdtemp(join(tmpdir(), "lab019-allowed-"));
    const outside = await mkdtemp(join(tmpdir(), "lab019-outside-"));
    const client = await bridge({ upload: { allowedRoots: [allowed], maxBytes: 1000 } });
    const good = await tempFile("ok.csv", "a,b\n1,2\n", allowed);
    const secret = await tempFile("payroll.csv", "salary\n1\n", outside);
    const link = join(allowed, "shortcut.csv");
    await symlink(secret, link);
    await mkdir(join(allowed, "folder.csv"));
    const setTicket = (override: Record<string, unknown>) => {
      for (const key of Object.keys(edge.ticketOverride)) delete edge.ticketOverride[key];
      Object.assign(edge.ticketOverride, override);
    };

    expect(text(await upload(client, secret))).toMatch(/outside the folders allowed/);
    expect(text(await upload(client, link))).toMatch(/outside the folders allowed/); // symlink pointing outside
    expect(text(await upload(client, await tempFile("a.txt", "x", allowed)))).toMatch(/CSV|xlsx/i);
    expect(text(await upload(client, join(allowed, "missing.csv")))).toMatch(/could not find a file/);
    expect(text(await upload(client, await tempFile("empty.csv", "", allowed)))).toMatch(/empty/);
    expect(text(await upload(client, await tempFile("large.csv", "x".repeat(2000), allowed)))).toMatch(/too large/);
    expect(text(await upload(client, join(allowed, "folder.csv")))).toMatch(/not a file/);

    edge.ticketOverride.max_bytes = 3;
    expect(text(await upload(client, good))).toMatch(/above Lab019's limit/);
    const hostile: [Record<string, unknown>, RegExp][] = [
      [{ upload_url: "http://api.lab019.ai/x" }, /HTTPS/],
      [{ upload_url: "https://evil.example.com/x" }, /unknown upload address/],
      [{ upload_url: "https://169.254.169.254/x" }, /unknown upload address/],
      [{ method: "GET" }, /method/],
    ];
    for (const [override, pattern] of hostile) {
      setTicket(override);
      expect(text(await upload(client, good)), JSON.stringify(override)).toMatch(pattern);
    }
    expect(edge.seen.uploads).toHaveLength(0);

    setTicket({ headers: { "x-amz-acl": "private", Authorization: "Bearer stolen", Host: "x" } });
    expect((await upload(client, good)).isError).toBeFalsy();
    expect(edge.seen.uploads).toHaveLength(1);
    expect(edge.seen.uploads[0]?.auth).toBeUndefined();

    setTicket({});
    edge.storageStatus = 307;
    const redirected = text(await upload(client, good));
    expect(redirected).toMatch(/network error/);
    expect(redirected).not.toContain("/storage/");
    edge.storageStatus = 403;
    expect(text(await upload(client, good))).toMatch(/HTTP 403/);
    expect(edge.seen.uploads).toHaveLength(1);

    const xlsx = await tempFile("list.xlsx", Buffer.from("PK\u0003\u0004fake"), allowed);
    edge.storageStatus = 200;
    expect((await upload(client, xlsx)).isError).toBeFalsy();
    expect(edge.seen.uploads.at(-1)?.type).toContain("spreadsheetml");

    await edge.close();
    expect((await upload(client, good)).isError).toBe(true);
    edge = await startFakeEdge({ withUploadTool: false });
  });
});
