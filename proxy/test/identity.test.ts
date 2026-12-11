import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { list } from "tar";
import {
  paths,
  type BlackBoxRecord,
  type GenesisRecord,
  type IntentRecord,
  type ResultRecord,
} from "@abb/contracts";
import {
  BlackBoxProxy,
  createToken,
  hashJson,
  listAgents,
  parseConfig,
  redact,
  resolveToken,
  revokeAgent,
  sha256,
  snapshotWorkspace,
  tempCanonicalJson,
} from "@abb/proxy";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/test-tool-server.ts", import.meta.url));
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const OPENAI = "sk-proj-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const GITHUB = "ghp_" + "a".repeat(36);

// ------------------------------------------------------------------ tokens --

test("tokens: created once, resolved to the agent, never stored raw", () => {
  const dir = tmp("abb-tokens-");
  const token = createToken(dir, "cleanup-agent");
  assert.match(token, /^bbt_[0-9a-f]{48}$/);
  assert.equal(resolveToken(dir, token), "cleanup-agent");
  assert.equal(resolveToken(dir, `${token}\n`), "cleanup-agent", "surrounding whitespace is ignored");
  assert.equal(resolveToken(dir, "bbt_" + "0".repeat(48)), null);
  assert.equal(resolveToken(dir, undefined), null);

  const file = readFileSync(paths.tokensFile(dir), "utf8");
  assert.ok(!file.includes(token), "raw token must not be on disk");
  assert.ok(file.includes(sha256(token)), "only its hash is stored");

  createToken(dir, "cleanup-agent");
  createToken(dir, "reviewer");
  assert.deepEqual(listAgents(dir), [
    { agent_id: "cleanup-agent", tokens: 2 },
    { agent_id: "reviewer", tokens: 1 },
  ]);
  assert.equal(revokeAgent(dir, "cleanup-agent"), 2);
  assert.equal(resolveToken(dir, token), null);
  assert.throws(() => createToken(dir, "bad id!"), /agent id/);
});

test("proxy refuses to start without a valid token", () => {
  const dir = tmp("abb-refuse-");
  const configFile = join(dir, "servers.json");
  writeFileSync(configFile, JSON.stringify({ servers: { tools: { transport: "stdio", command: process.execPath, args: [fixture] } } }));
  for (const token of [undefined, "bbt_" + "f".repeat(48)]) {
    const run = spawnSync(
      process.execPath,
      ["--conditions=source", "--import", "tsx", "cli/src/index.ts", "proxy", "--config", configFile],
      { cwd: repoRoot, env: { ...process.env, BLACKBOX_DATA_DIR: dir, BLACKBOX_TOKEN: token ?? "" }, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(run.status, 1, "exits with an error");
    assert.match(run.stderr, /refused: BLACKBOX_TOKEN/);
    assert.equal(run.stdout, "", "nothing on stdout (it is the MCP channel)");
  }
});

// --------------------------------------------------------------- redaction --

test("redaction masks known secret formats and sensitive fields, keeping their hashes", () => {
  const input = {
    cmd: `curl -H "Authorization: Bearer ${"t".repeat(24)}" https://api.example.com`,
    env_file: `# config\nDEBUG=true\nOPENAI_API_KEY=${OPENAI}\nexport GITHUB_TOKEN=${GITHUB}\n`,
    nested: [{ password: "hunter2-but-longer" }, { note: "nothing secret here, just sk words" }],
    db: "postgres://app:s3cretPass@db.example.com:5432/main",
    max_tokens: 512,
  };
  const before = JSON.stringify(input);
  const { value, redactions } = redact(input, "/args");

  assert.equal(JSON.stringify(input), before, "input is never modified");
  assert.match(value.cmd, /Bearer \[REDACTED:bearer_token\]/);
  assert.match(value.env_file, /OPENAI_API_KEY=\[REDACTED:openai_key\]/);
  assert.match(value.env_file, /GITHUB_TOKEN=\[REDACTED:github_token\]/);
  assert.match(value.env_file, /DEBUG=true/, "non-secret lines are kept");
  assert.equal(value.nested[0]!.password, "[REDACTED:sensitive_field]");
  assert.equal(value.nested[1]!.note, "nothing secret here, just sk words");
  assert.equal(value.db, "postgres://app:[REDACTED:url_password]@db.example.com:5432/main");
  assert.equal(value.max_tokens, 512, "max_tokens is not a secret");

  const serialized = JSON.stringify(value);
  for (const secret of [OPENAI, GITHUB, "hunter2-but-longer", "s3cretPass", "t".repeat(24)]) {
    assert.ok(!serialized.includes(secret), `"${secret.slice(0, 8)}…" must not survive`);
    assert.ok(redactions.some((r) => r.value_hash === sha256(secret)), "its hash is recorded");
  }
  assert.ok(redactions.every((r) => r.path.startsWith("/args/")));
  assert.ok(redactions.some((r) => r.path === "/args/nested/0/password"));
});

// ---------------------------------------------------------------- snapshot --

test("snapshot packs the workspace and leaves out excluded folders", async () => {
  const ws = tmp("abb-ws-");
  mkdirSync(join(ws, "data"));
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "data", "customers.csv"), "id,name\n1,Ada\n");
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "ignored");

  const bytes = await snapshotWorkspace(ws);
  const listDir = tmp("abb-list-");
  const archive = join(listDir, "snap.tar.gz");
  writeFileSync(archive, bytes);
  const entries: string[] = [];
  await list({ file: archive, onReadEntry: (e) => void entries.push(e.path) });

  assert.ok(entries.some((p) => p.endsWith("data/customers.csv")));
  assert.ok(!entries.some((p) => p.includes("node_modules")), "node_modules is excluded");
  await assert.rejects(snapshotWorkspace(join(ws, "missing")), /not a folder/);
});

// ------------------------------------------------------------- integration --

test("proxy seals the snapshot in genesis and stores only redacted payloads", async () => {
  const dataDir = tmp("abb-step2-");
  const ws = tmp("abb-step2-ws-");
  writeFileSync(join(ws, "notes.txt"), "hello");

  const config = parseConfig(
    {
      servers: { tools: { transport: "stdio", command: process.execPath, args: ["--import", "tsx", fixture], cwd: repoRoot } },
      workspace: { root: ws },
    },
    repoRoot,
  );
  const proxy = new BlackBoxProxy({ config, dataDir, agentId: "cleanup-agent" });
  await proxy.start();
  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(clientSide);

  // The echo tool returns its input, so the secret appears in both args and result.
  const secretText = `OPENAI_API_KEY=${OPENAI}`;
  const res = await client.callTool({ name: "tools__echo", arguments: { text: secretText } });
  const agentSaw = (res as { content: Array<{ text: string }> }).content[0]!.text;
  assert.equal(agentSaw, secretText, "the agent still receives the real result");

  await client.close();
  await proxy.shutdown("client_closed");

  const records = readFileSync(paths.recordsFile(dataDir, proxy.sessionId), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as BlackBoxRecord);
  const genesis = records[0] as GenesisRecord;
  const intent = records[1] as IntentRecord;
  const result = records[2] as ResultRecord;

  // Snapshot: sealed in genesis and present in the blob store.
  assert.ok(genesis.workspace.snapshot_blob, "snapshot is sealed");
  assert.equal(genesis.workspace.root, ws);
  const snapshotBytes = readFileSync(paths.blobFile(dataDir, genesis.workspace.snapshot_blob!));
  assert.equal(sha256(snapshotBytes), genesis.workspace.snapshot_blob, "blob matches its hash");

  // Intent: redacted args, original-args hash, one redaction.
  assert.deepEqual(intent.args, { text: "OPENAI_API_KEY=[REDACTED:openai_key]" });
  assert.equal(intent.args_hash, hashJson({ text: secretText }));
  assert.deepEqual(intent.redactions.map((r) => [r.path, r.kind]), [["/args/text", "openai_key"]]);

  // Result: redacted blob + preview, original-payload hash.
  assert.equal(result.preview, "OPENAI_API_KEY=[REDACTED:openai_key]");
  assert.equal(result.result_hash, hashJson(res));
  const blob = readFileSync(paths.blobFile(dataDir, result.result_blob!), "utf8");
  assert.ok(!blob.includes(OPENAI), "secret is not in the stored result");
  assert.equal(sha256(blob), result.result_blob);
  assert.equal(blob, tempCanonicalJson(JSON.parse(blob)));
  assert.ok(result.redactions.length >= 1 && result.redactions.every((r) => r.path.startsWith("/result/")));

  // Nothing on disk for this session contains the secret.
  const allRecords = readFileSync(paths.recordsFile(dataDir, proxy.sessionId), "utf8");
  assert.ok(!allRecords.includes(OPENAI));
});
