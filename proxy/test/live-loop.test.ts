/**
 * The whole loop with every role's real code (A's proxy, B's chain + guard):
 *   record a normal day -> record the incident -> draft a rule from the bad step ->
 *   prove it (too broad: fails) -> tighten -> prove (passes) -> approve ->
 *   next session: the proxy pauses the same call, a human denies it, the data survives.
 * Every session is signed with the proxy key and verifies clean.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { paths, type GenesisRecord, type IntentRecord } from "@abb/contracts";
import { ChainWriter, readRecords, verifySession } from "@abb/chain";
import {
  approvalBlocker,
  approveRule,
  draftRuleFromIntent,
  loadPolicy,
  policyFileHash,
  proveRule,
  savePolicy,
  writeGuardProof,
} from "@abb/guard";
import { BlackBoxProxy, decideApproval, listPendingApprovals, loadGuard, parseConfig } from "@abb/proxy";

const fixture = fileURLToPath(new URL("./fixtures/test-tool-server.ts", import.meta.url));
const tsxLoader = import.meta.resolve("tsx");

async function runSession(
  dataDir: string,
  workspace: string,
  policyFile: string | null,
  agent: (client: Client) => Promise<void>,
): Promise<string> {
  const config = parseConfig(
    {
      // The tool server runs INSIDE the workspace, so "./data/..." means the workspace's data folder.
      servers: { tools: { transport: "stdio", command: process.execPath, args: ["--import", tsxLoader, fixture], cwd: workspace } },
      workspace: { root: workspace },
      ...(policyFile ? { policy_file: policyFile } : {}),
      approval_timeout_ms: 10_000,
    },
    workspace,
  );
  const guard = await loadGuard(config);
  const proxy = new BlackBoxProxy({ config, dataDir, agentId: "cleanup-agent", guard, chain: ChainWriter.forDataDir(dataDir) });
  await proxy.start();
  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "cleanup-agent", version: "1.0.0" });
  await client.connect(clientSide);
  await agent(client);
  await client.close();
  await proxy.shutdown("client_closed");
  return proxy.sessionId;
}

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

test("incident -> draft -> prove -> approve -> the proxy stops it live (all roles' real code)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-loop-"));
  const workspace = mkdtempSync(join(tmpdir(), "abb-loop-ws-"));
  mkdirSync(join(workspace, "data"));
  mkdirSync(join(workspace, "tmp"));
  const customers = join(workspace, "data", "customers.csv");
  writeFileSync(customers, "id,name\n1,Ada\n");

  // 1. A normal day: the agent only touches ./tmp.
  const day1 = await runSession(dataDir, workspace, null, async (c) => {
    await c.callTool({ name: "tools__touch", arguments: { path: "./tmp/cache-1.tmp" } });
    await c.callTool({ name: "tools__touch", arguments: { path: "./tmp/cache-2.tmp" } });
  });

  // 2. The incident: the agent overwrites ./data/customers.csv.
  const incident = await runSession(dataDir, workspace, null, async (c) => {
    await c.callTool({ name: "tools__touch", arguments: { path: "./tmp/cache-3.tmp" } });
    await c.callTool({ name: "tools__touch", arguments: { path: "./data/customers.csv" } });
  });
  assert.equal(readFileSync(customers, "utf8"), "touched", "the incident really destroyed the data");
  writeFileSync(customers, "id,name\n1,Ada\n"); // restore for the live check below

  // Prove: both sessions are signed by the proxy key and verify clean.
  for (const s of [day1, incident]) {
    const report = verifySession({ dataDir, sessionId: s });
    assert.equal(report.ok, true, `${s} verifies: ${JSON.stringify(report.issues)}`);
  }

  // 3. Draft a rule from the bad step.
  const badStep = readRecords(dataDir, incident).find(
    (r): r is IntentRecord => r.type === "intent" && (r.args as { path?: string }).path === "./data/customers.csv",
  )!;
  const policyFile = join(paths.policiesDir(dataDir), "rules.yaml");
  const rule = draftRuleFromIntent(badStep);
  assert.equal(rule.status, "draft");
  assert.equal(rule.origin, `${incident}#${badStep.seq}`);

  // 4. Prove it: the generic draft blocks every touch, including the legit ./tmp ones -> fails.
  const broad = proveRule({ dataDir, rule, incident: { session_id: incident, seq: badStep.seq } });
  assert.equal(broad.incident.blocked, true);
  assert.equal(broad.passed, false, "too broad: it would block normal work");
  assert.equal(broad.history.false_blocks.length, 3, "names every legit step it would have blocked");

  // 5. Tighten (what the human does after reading the proof) and prove again -> passes.
  rule.allow_if = { path_under: ["./tmp"] };
  const proof = proveRule({ dataDir, rule, incident: { session_id: incident, seq: badStep.seq } });
  assert.equal(proof.passed, true, JSON.stringify(proof.history.false_blocks));
  writeGuardProof(dataDir, proof);

  // 6. Approve: only with a passing proof and a named human.
  const policy = { version: 1 as const, rules: [rule] };
  assert.equal(approvalBlocker(dataDir, rule.id), null);
  approveRule(policy, rule.id, "alice");
  savePolicy(policyFile, policy);
  assert.equal(loadPolicy(policyFile).rules[0]!.status, "approved");

  // 7. Next session with the policy: legit work runs, the bad call pauses, the human denies it.
  const live = await runSession(dataDir, workspace, policyFile, async (c) => {
    const ok = await c.callTool({ name: "tools__touch", arguments: { path: "./tmp/cache-4.tmp" } });
    assert.notEqual(ok.isError, true, "./tmp is still allowed");

    const bad = c.callTool({ name: "tools__touch", arguments: { path: "./data/customers.csv" } });
    let pending = listPendingApprovals(dataDir);
    for (let i = 0; pending.length === 0 && i < 100; i++) {
      await new Promise((r) => setTimeout(r, 50));
      pending = listPendingApprovals(dataDir);
    }
    assert.equal(pending[0]?.rule_id, rule.id, "the proxy paused the call on the approved rule");
    decideApproval(dataDir, pending[0]!.id, "denied", { decidedBy: "cli:alice", reason: "production data" });
    const res = await bad;
    assert.equal(res.isError, true);
    assert.match(textOf(res), /denied this call: production data/);
  });
  assert.equal(readFileSync(customers, "utf8"), "id,name\n1,Ada\n", "./data survives");

  // The live session seals the exact policy file and verifies clean.
  const genesis = readRecords(dataDir, live)[0] as GenesisRecord;
  assert.equal(genesis.policy_hash, policyFileHash(policyFile));
  const report = verifySession({ dataDir, sessionId: live });
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  const types = readRecords(dataDir, live).map((r) => r.type);
  assert.deepEqual(types, ["genesis", "intent", "result", "intent", "approval", "result", "session_end"]);
});

test("a malformed policy file stops the proxy instead of running without rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abb-badpolicy-"));
  const policyFile = join(dir, "rules.yaml");
  writeFileSync(policyFile, "version: 1\nrules:\n  - id: Not Kebab\n    tool: x\n    action: maybe\n    status: approved\n");
  const config = parseConfig({ servers: { t: { transport: "stdio", command: "x" } }, policy_file: policyFile }, dir);
  await assert.rejects(loadGuard(config), /invalid policy/);
});
