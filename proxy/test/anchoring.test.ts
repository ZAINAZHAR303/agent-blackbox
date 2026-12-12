import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChainWriter, readRecords, verifySession } from "@abb/chain";
import { anchorConfigFromEnv, anchorLookup } from "@abb/anchor";
import { BlackBoxProxy, anchorerFromEnv, parseConfig, type Anchorer, type AnchorHeadInput } from "@abb/proxy";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/test-tool-server.ts", import.meta.url));
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

async function session(dataDir: string, anchorer: Anchorer | undefined, calls: number) {
  const config = parseConfig(
    { servers: { tools: { transport: "stdio", command: process.execPath, args: ["--import", "tsx", fixture], cwd: repoRoot } } },
    repoRoot,
  );
  const proxy = new BlackBoxProxy({
    config,
    dataDir,
    agentId: "cleanup-agent",
    chain: ChainWriter.forDataDir(dataDir),
    ...(anchorer ? { anchorer } : {}),
  });
  await proxy.start();
  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(clientSide);
  for (let i = 0; i < calls; i++) {
    const res = await client.callTool({ name: "tools__echo", arguments: { text: `call ${i}` } });
    assert.notEqual(res.isError, true, "calls keep working whatever the anchor does");
  }
  await client.close();
  await proxy.shutdown("client_closed");
  return proxy;
}

test("anchors every N records and once more at session end", async () => {
  const dataDir = tmp("abb-anchor-fake-");
  const heads: AnchorHeadInput[] = [];
  const fake: Anchorer = {
    everyN: 3,
    anchor: (h) => {
      heads.push(h);
      return { ref: `commit-${h.seq}`, pushed: false, warning: null };
    },
  };
  // 4 calls -> genesis(0), 8 intent/result records (1..8), session_end(9)
  const proxy = await session(dataDir, fake, 4);
  const records = readRecords(dataDir, proxy.sessionId);
  const last = records.at(-1)!;
  assert.equal(last.type, "session_end");

  const final = proxy.anchorAttempts.filter((a) => a.kind === "final");
  assert.deepEqual(final.map((a) => a.seq), [last.seq], "the final head is always anchored");
  const periodic = proxy.anchorAttempts.filter((a) => a.kind === "periodic").map((a) => a.seq);
  assert.ok(periodic.includes(2) && periodic.includes(5), `periodic anchors at seq 2 and 5, got ${periodic}`);
  assert.ok(periodic.every((s) => [2, 5, 8].includes(s)), "only every 3rd record");

  // Each anchored hash is the real hash of that record.
  for (const h of heads) assert.equal(h.hash, records[h.seq]!.hash);
});

test("the final head is anchored even when session_end lands exactly on an every-N boundary", async () => {
  // 3 calls with N = 4 -> periodic due at seq 3 and at seq 7, which is session_end itself.
  const dataDir = tmp("abb-anchor-edge-");
  const fake: Anchorer = { everyN: 4, anchor: (h) => ({ ref: `c${h.seq}`, pushed: false, warning: null }) };
  const proxy = await session(dataDir, fake, 3);
  const last = readRecords(dataDir, proxy.sessionId).at(-1)!;
  assert.equal(last.seq, 7);
  assert.ok(
    proxy.anchorAttempts.some((a) => a.seq === last.seq && a.ok),
    `seq ${last.seq} must be anchored, got ${JSON.stringify(proxy.anchorAttempts)}`,
  );
});

test("a failing anchor never breaks the session", async () => {
  const dataDir = tmp("abb-anchor-broken-");
  const broken: Anchorer = {
    everyN: 2,
    anchor: () => {
      throw new Error("git is not installed");
    },
  };
  const proxy = await session(dataDir, broken, 3);
  assert.ok(proxy.anchorAttempts.length > 0);
  assert.ok(proxy.anchorAttempts.every((a) => !a.ok && a.message === "git is not installed"));
  const report = verifySession({ dataDir, sessionId: proxy.sessionId });
  assert.equal(report.ok, true, "the recording itself is intact");
});

test("anchoring is off unless an anchor repo is configured", () => {
  assert.equal(anchorerFromEnv({}, "/data"), null);
  assert.equal(anchorerFromEnv({ ANCHOR_EVERY_N: "10" }, "/data"), null);
  assert.equal(anchorerFromEnv({ ANCHOR_REPO_DIR: "/somewhere", ANCHOR_EVERY_N: "10" }, "/data")?.everyN, 10);
});

test("with a real Git anchor repo, verify reports the session head as anchored and matched", async () => {
  const dataDir = tmp("abb-anchor-git-");
  const env = { ANCHOR_REPO_DIR: join(dataDir, "anchor-repo"), ANCHOR_EVERY_N: "4" };
  const anchorer = anchorerFromEnv(env, dataDir)!;
  const proxy = await session(dataDir, anchorer, 3);
  assert.ok(proxy.anchorAttempts.every((a) => a.ok), JSON.stringify(proxy.anchorAttempts));

  const records = readRecords(dataDir, proxy.sessionId);
  const report = verifySession({ dataDir, sessionId: proxy.sessionId, anchor: anchorLookup(anchorConfigFromEnv(env, dataDir)) });
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.anchor.status, "matched");
  assert.equal(report.anchor.anchored_seq, records.at(-1)!.seq, "the session's final head is anchored");

  // Only hashes went into the anchor repo, never log content.
  const anchored = readFileSync(join(env.ANCHOR_REPO_DIR, "anchors", `${proxy.sessionId}.jsonl`), "utf8");
  assert.ok(!anchored.includes("call 0"), "no tool arguments in the anchor repo");
  assert.match(anchored, /"head_hash":"sha256:[0-9a-f]{64}"/);
});
