import { test } from "node:test";
import assert from "node:assert/strict";
import { SandcoveryProvider, providerFromEnv } from "@abb/replay";

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

/**
 * A fake Sandcovery API, shaped like the real one (docs/sandboxes.md). `denyAll` = whether the
 * routed provider can deny egress; the sponsored Amazon EC2 pool cannot (422 "unsupported").
 */
function fakeSandcovery(opts: { denyAll: boolean; creatingPolls?: number; namespaceWorks?: boolean }) {
  const calls: Call[] = [];
  let polls = opts.creatingPolls ?? 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "") + url.search;
    const method = init?.method ?? "GET";
    const raw = init?.body;
    const body = Buffer.isBuffer(raw) ? raw : typeof raw === "string" ? JSON.parse(raw) : undefined;
    calls.push({ method, path, body, headers: Object.fromEntries(Object.entries(init?.headers ?? {})) as Record<string, string> });
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

    if (method === "POST" && path === "/sandboxes") {
      const egress = (body as { egress?: { mode?: string } }).egress;
      if (egress && !opts.denyAll) {
        return json(422, { error: "unsupported", message: "ec2: Amazon EC2 cannot apply deny_all egress." });
      }
      return json(201, { id: "sbx_1", status: polls > 0 ? "creating" : "running", provider: "ec2" });
    }
    if (method === "GET" && path === "/sandboxes/sbx_1") {
      polls -= 1;
      return json(200, { id: "sbx_1", status: polls > 0 ? "creating" : "running" });
    }
    if (method === "POST" && path === "/sandboxes/sbx_1/exec") {
      const command = (body as { command: string }).command;
      if (command.includes("unshare -n") && opts.namespaceWorks === false) {
        return json(200, { exit_code: 1, stdout: "", stderr: "unshare: unshare failed: Operation not permitted" });
      }
      return json(200, { exit_code: 0, stdout: "", stderr: "" });
    }
    if (method === "PUT" && path.startsWith("/sandboxes/sbx_1/files/content?path=")) return json(200, { size_bytes: 3 });
    if (method === "DELETE" && path === "/sandboxes/sbx_1") return json(200, { id: "sbx_1", status: "destroyed" });
    return json(404, { error: "not_found", message: path });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

const cfg = { apiKey: "ak_test", slug: "sandcovery/2x4:cheapest" };

test("sandcovery: asks for deny_all egress; on a provider that can't, isolates every command with unshare -n", async () => {
  const api = fakeSandcovery({ denyAll: false, creatingPolls: 2 });
  try {
    const sandbox = await new SandcoveryProvider(cfg, 1).create({ ttlSeconds: 600 });
    assert.equal(sandbox.isolation, "namespace");
    const creates = api.calls.filter((c) => c.method === "POST" && c.path === "/sandboxes");
    assert.deepEqual(creates.map((c) => (c.body as { egress?: unknown }).egress), [{ mode: "deny_all" }, undefined]);
    assert.ok(creates.every((c) => c.headers.authorization === "Bearer ak_test" && c.headers["idempotency-key"]));
    assert.ok(api.calls.some((c) => c.method === "GET"), "waited while the sandbox was creating");

    await sandbox.exec(["bash", "-c", "rm -rf ./data"]);
    const last = api.calls.at(-1)!;
    assert.match((last.body as { command: string }).command, /^cd \/workspace && .* unshare -n -- bash -c 'rm -rf \.\/data'$/);

    await sandbox.uploadFile(Buffer.from([0, 255, 10]), "/tmp/snapshot.tar.gz");
    const put = api.calls.at(-1)!;
    assert.equal(put.method, "PUT");
    assert.equal(put.path, "/sandboxes/sbx_1/files/content?path=%2Ftmp%2Fsnapshot.tar.gz");
    assert.equal(put.headers["content-type"], "application/octet-stream");
    assert.deepEqual([...(put.body as Buffer)], [0, 255, 10], "raw bytes, not base64");

    await sandbox.destroy();
    assert.equal(api.calls.at(-1)!.method, "DELETE");
  } finally {
    api.restore();
  }
});

test("sandcovery: a provider that denies egress itself needs no namespace", async () => {
  const api = fakeSandcovery({ denyAll: true });
  try {
    const sandbox = await new SandcoveryProvider(cfg, 1).create({ ttlSeconds: 600 });
    assert.equal(sandbox.isolation, "provider");
    await sandbox.exec(["ls"]);
    assert.doesNotMatch((api.calls.at(-1)!.body as { command: string }).command, /unshare/);
  } finally {
    api.restore();
  }
});

test("sandcovery: fails closed (and cleans up) when the network can't be isolated", async () => {
  const api = fakeSandcovery({ denyAll: false, namespaceWorks: false });
  try {
    await assert.rejects(new SandcoveryProvider(cfg, 1).create({ ttlSeconds: 600 }), /cannot isolate the network/);
    assert.equal(api.calls.at(-1)!.method, "DELETE", "the sandbox is destroyed, not left running");
  } finally {
    api.restore();
  }
});

test("providerFromEnv: an empty SANDBOX_PROVIDER means docker, sandcovery needs a key", () => {
  assert.equal(providerFromEnv({ SANDBOX_PROVIDER: "" }).name, "docker");
  assert.equal(providerFromEnv({ SANDBOX_PROVIDER: "sandcovery", SANDCOVERY_API_KEY: "ak_x" }).name, "sandcovery");
  assert.throws(() => providerFromEnv({ SANDBOX_PROVIDER: "sandcovery", SANDCOVERY_API_KEY: "" }), /SANDCOVERY_API_KEY is not set/);
});
