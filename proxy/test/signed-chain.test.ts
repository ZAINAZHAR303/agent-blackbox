import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { paths } from "@abb/contracts";
import { ChainWriter, verifySession } from "@abb/chain";
import { anchorHead, anchorLookup } from "@abb/anchor";
import { BlackBoxProxy, parseConfig } from "@abb/proxy";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/test-tool-server.ts", import.meta.url));

test("a real proxy session signed with ChainWriter verifies, and tampering is named", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-signed-"));
  const config = parseConfig(
    { servers: { tools: { transport: "stdio", command: process.execPath, args: ["--import", "tsx", fixture], cwd: repoRoot, replay_class: "local" } } },
    repoRoot,
  );
  const chain = ChainWriter.forDataDir(dataDir);
  const proxy = new BlackBoxProxy({ config, dataDir, agentId: "test-agent", chain });
  await proxy.start();
  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "c", version: "1" });
  await client.connect(clientSide);
  await client.callTool({ name: "tools__echo", arguments: { text: "first" } });
  await client.callTool({ name: "tools__echo", arguments: { text: "second" } });
  await client.close();
  await proxy.shutdown("client_closed");

  // anchor the head, then verify against it
  const anchorCfg = { dir: join(dataDir, "anchor-repo") };
  const records = readFileSync(paths.recordsFile(dataDir, proxy.sessionId), "utf8").trim().split("\n");
  const head = JSON.parse(records[records.length - 1]!) as { seq: number; hash: `sha256:${string}` };
  anchorHead(anchorCfg, { sessionId: proxy.sessionId, seq: head.seq, hash: head.hash });

  const ok = verifySession({ dataDir, sessionId: proxy.sessionId, anchor: anchorLookup(anchorCfg) });
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.ok, true);
  assert.equal(ok.anchor.status, "matched");
  assert.match(records[0]!, /"proxy_public_key":"ed25519:[A-Za-z0-9_-]{43}"/);

  // hide the second call's args
  const tampered = [...records];
  tampered[3] = tampered[3]!.replace("second", "hidden");
  writeFileSync(paths.recordsFile(dataDir, proxy.sessionId), tampered.join("\n") + "\n");
  const bad = verifySession({ dataDir, sessionId: proxy.sessionId, anchor: anchorLookup(anchorCfg) });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((i) => i.kind === "hash_mismatch" && i.seq === 3), JSON.stringify(bad.issues));
});
