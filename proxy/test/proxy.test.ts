import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  GENESIS_PREV_HASH,
  paths,
  type BlackBoxRecord,
  type GenesisRecord,
  type IntentRecord,
  type ResultRecord,
  type SessionEndRecord,
  type SessionMeta,
} from "@abb/contracts";
import { BlackBoxProxy, createToken, parseConfig } from "@abb/proxy";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/test-tool-server.ts", import.meta.url));

/** One upstream server called "tools", started with node + tsx from the repo root. */
const testServers = {
  tools: {
    transport: "stdio" as const,
    command: process.execPath,
    args: ["--import", "tsx", fixture],
    cwd: repoRoot,
    replay_class: "local" as const,
  },
};

const readRecords = (dataDir: string, sessionId: string): BlackBoxRecord[] =>
  readFileSync(paths.recordsFile(dataDir, sessionId), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as BlackBoxRecord);

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text;

test("proxy forwards calls and writes a write-ahead intent/result chain", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-proxy-"));
  const config = parseConfig({ servers: testServers, call_timeout_ms: 400 }, repoRoot);
  const proxy = new BlackBoxProxy({ config, dataDir, agentId: "test-agent" });
  await proxy.start();

  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "test-agent-client", version: "9.9.9" });
  await client.connect(clientSide);

  // Tools are exposed with the server prefix.
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["tools__big", "tools__crash", "tools__echo", "tools__fail", "tools__slow", "tools__touch"]);

  // ok
  const echo = await client.callTool({ name: "tools__echo", arguments: { text: "hello" } });
  assert.equal(text(echo), "hello");
  // tool error is passed through, not thrown
  const fail = await client.callTool({ name: "tools__fail", arguments: {} });
  assert.equal(fail.isError, true);
  // JSON-RPC error is passed through as an error
  await assert.rejects(client.callTool({ name: "tools__crash", arguments: {} }), /tool crashed/);
  // timeout
  await assert.rejects(client.request({ method: "tools/call", params: { name: "tools__slow", arguments: { ms: 3000 } } }, CallToolResultSchema, { timeout: 10_000 }), /timed out|Request timed out/i);
  // big output: preview truncated, full payload in a blob
  await client.callTool({ name: "tools__big", arguments: {} });
  // unknown tool: rejected, and nothing is recorded for it
  await assert.rejects(client.callTool({ name: "tools__nope", arguments: {} }), /Unknown tool/);

  await client.close();
  await proxy.shutdown("client_closed");

  const records = readRecords(dataDir, proxy.sessionId);
  // seq 0.. with no gaps, each record linked to the previous one
  records.forEach((r, i) => {
    assert.equal(r.seq, i);
    assert.equal(r.prev_hash, i === 0 ? GENESIS_PREV_HASH : records[i - 1]!.hash);
    assert.equal(r.agent_id, "test-agent");
    assert.equal(r.session_id, proxy.sessionId);
  });

  const genesis = records[0] as GenesisRecord;
  assert.equal(genesis.type, "genesis");
  assert.deepEqual(genesis.client_info, { name: "test-agent-client", version: "9.9.9" });
  assert.equal(genesis.tool_servers[0]?.server_info?.name, "test-tools");
  assert.equal(genesis.tool_servers[0]?.tools.length, 6);

  // Five calls -> five intent/result pairs, each intent immediately before its result.
  const types = records.map((r) => r.type);
  assert.deepEqual(types, [
    "genesis",
    "intent", "result",
    "intent", "result",
    "intent", "result",
    "intent", "result",
    "intent", "result",
    "session_end",
  ]);
  const results = records.filter((r): r is ResultRecord => r.type === "result");
  assert.deepEqual(results.map((r) => r.status), ["ok", "tool_error", "protocol_error", "timeout", "ok"]);
  for (const r of results) {
    const intent = records[r.intent_seq] as IntentRecord;
    assert.equal(intent.type, "intent");
    assert.equal(intent.seq, r.seq - 1);
    assert.ok(r.result_blob && existsSync(paths.blobFile(dataDir, r.result_blob)), "result blob stored");
  }
  const echoIntent = records[1] as IntentRecord;
  assert.equal(echoIntent.server, "tools");
  assert.equal(echoIntent.tool, "echo");
  assert.deepEqual(echoIntent.args, { text: "hello" });
  assert.equal(echoIntent.guard.decision, "allow");
  assert.equal(results[0]!.preview, "hello");
  assert.ok(results[4]!.preview!.length <= 501, "big preview is truncated");

  const end = records.at(-1) as SessionEndRecord;
  assert.equal(end.reason, "client_closed");
  assert.deepEqual(end.counts, { intents: 5, results: 5, blocked: 0, approvals: 0 });

  const meta = JSON.parse(readFileSync(paths.sessionMetaFile(dataDir, proxy.sessionId), "utf8")) as SessionMeta;
  assert.equal(meta.status, "closed");
  assert.equal(meta.record_count, records.length);
  assert.equal(meta.head_hash, end.hash);
});

test("stdio entry point records a real agent session end to end", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-stdio-"));
  const configFile = join(dataDir, "servers.json");
  writeFileSync(configFile, JSON.stringify({ servers: testServers }));
  const token = createToken(dataDir, "stdio-agent");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--conditions=source", "--import", "tsx", "cli/src/index.ts", "proxy", "--config", configFile],
    cwd: repoRoot,
    env: { BLACKBOX_DATA_DIR: dataDir, BLACKBOX_TOKEN: token, BLACKBOX_QUIET: "1" },
    stderr: "inherit",
  });
  const client = new Client({ name: "stdio-test-client", version: "1.0.0" });
  await client.connect(transport);
  const res = await client.callTool({ name: "tools__echo", arguments: { text: "via stdio" } });
  assert.equal(text(res), "via stdio");
  await client.close();

  // Exactly one session was written, with genesis, intent and result on disk.
  const sessionsDir = paths.sessionsDir(dataDir);
  const { readdirSync } = await import("node:fs");
  const sessions = readdirSync(sessionsDir);
  assert.equal(sessions.length, 1);
  const records = readRecords(dataDir, sessions[0]!);
  assert.deepEqual(records.slice(0, 3).map((r) => r.type), ["genesis", "intent", "result"]);
  assert.ok(records.every((r) => r.agent_id === "stdio-agent"));
  assert.equal((records[2] as ResultRecord).status, "ok");
});
