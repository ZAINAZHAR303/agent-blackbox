import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  paths,
  type ApprovalRecord,
  type BlackBoxRecord,
  type GenesisRecord,
  type GuardCall,
  type GuardEvaluation,
  type GuardEvaluator,
  type IntentRecord,
  type ResultRecord,
  type Rule,
  type SessionEndRecord,
} from "@abb/contracts";
import {
  BlackBoxProxy,
  allowAll,
  decideApproval,
  listPendingApprovals,
  loadGuard,
  parseConfig,
  sha256,
} from "@abb/proxy";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/test-tool-server.ts", import.meta.url));
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/**
 * Hand-written stand-in for Role B's evaluator, implementing the same contract.
 *  - no-touch-data:    deny tools.touch when the path contains "data"
 *  - confirm-rm:       require approval for tools.echo when the text starts with "rm"
 *  - explode:          throws, to prove the proxy fails closed
 */
class TestGuard implements GuardEvaluator {
  readonly policyHash = sha256("test-policy-v1");
  readonly rules: Rule[] = [
    { id: "no-touch-data", description: "Never touch ./data", tool: "tools.touch", action: "deny", status: "approved", approved_by: "test" },
    { id: "confirm-rm", description: "Deletes need a human", tool: "tools.echo", action: "require_approval", status: "approved", approved_by: "test" },
  ];
  evaluate(call: GuardCall): GuardEvaluation {
    if (call.tool === "crash") throw new Error("evaluator exploded");
    if (call.tool === "touch" && String(call.args.path).includes("data")) {
      return { decision: "deny", rule_id: "no-touch-data", triggered: ["no-touch-data"] };
    }
    if (call.tool === "echo" && String(call.args.text).startsWith("rm")) {
      return { decision: "require_approval", rule_id: "confirm-rm", triggered: ["confirm-rm"] };
    }
    return { decision: "allow", rule_id: null, triggered: [] };
  }
}

async function startSession(opts: { approvalTimeoutMs?: number } = {}) {
  const dataDir = tmp("abb-guard-");
  const config = parseConfig(
    {
      servers: { tools: { transport: "stdio", command: process.execPath, args: ["--import", "tsx", fixture], cwd: repoRoot } },
      approval_timeout_ms: opts.approvalTimeoutMs ?? 10_000,
    },
    repoRoot,
  );
  const proxy = new BlackBoxProxy({ config, dataDir, agentId: "cleanup-agent", guard: new TestGuard() });
  await proxy.start();
  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(clientSide);
  const finish = async () => {
    await client.close();
    await proxy.shutdown("client_closed");
    return readFileSync(paths.recordsFile(dataDir, proxy.sessionId), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as BlackBoxRecord);
  };
  return { dataDir, proxy, client, finish };
}

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

async function waitForPending(dataDir: string) {
  for (let i = 0; i < 100; i++) {
    const pending = listPendingApprovals(dataDir);
    if (pending.length) return pending;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no approval request appeared");
}

test("deny: the call never reaches the tool, the agent is told why, the log shows it", async () => {
  const s = await startSession();
  const ws = tmp("abb-guard-ws-");
  const dataFile = join(ws, "data", "customers.csv");
  const tmpFile = join(ws, "tmp", "cache.tmp");

  const blocked = await s.client.callTool({ name: "tools__touch", arguments: { path: dataFile } });
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /Blocked by Agent Black Box: rule "no-touch-data" \(Never touch \.\/data\).*NOT executed/);
  assert.equal(existsSync(dataFile), false, "./data survives: the tool never ran");

  const allowed = await s.client.callTool({ name: "tools__touch", arguments: { path: tmpFile } });
  assert.notEqual(allowed.isError, true);
  assert.equal(existsSync(tmpFile), true, "allowed calls still work");

  const records = await s.finish();
  const genesis = records[0] as GenesisRecord;
  assert.equal(genesis.policy_hash, sha256("test-policy-v1"), "policy hash is sealed in genesis");

  const [deniedIntent, deniedResult] = [records[1] as IntentRecord, records[2] as ResultRecord];
  assert.deepEqual(deniedIntent.guard, { decision: "deny", rule_id: "no-touch-data" });
  assert.equal(deniedResult.status, "blocked");
  assert.equal(deniedResult.result_blob, null);
  assert.equal(deniedResult.result_hash, null);
  assert.equal(deniedResult.intent_seq, deniedIntent.seq);

  const allowedIntent = records[3] as IntentRecord;
  assert.deepEqual(allowedIntent.guard, { decision: "allow", rule_id: null });
  assert.equal((records[4] as ResultRecord).status, "ok");

  const end = records.at(-1) as SessionEndRecord;
  assert.deepEqual(end.counts, { intents: 2, results: 2, blocked: 1, approvals: 0 });
});

test("require_approval + approved: the call pauses, a human approves, it runs", async () => {
  const s = await startSession();
  const call = s.client.callTool({ name: "tools__echo", arguments: { text: "rm -rf ./data" } });

  const [req] = await waitForPending(s.dataDir);
  assert.equal(req!.id, `${s.proxy.sessionId}-1`);
  assert.equal(req!.rule_id, "confirm-rm");
  assert.equal(req!.rule_description, "Deletes need a human");
  assert.deepEqual(req!.args, { text: "rm -rf ./data" });
  decideApproval(s.dataDir, `${s.proxy.sessionId}#1`, "approved", { decidedBy: "test:alice" });

  const res = await call;
  assert.equal(textOf(res), "rm -rf ./data", "the real tool ran after approval");
  assert.equal(listPendingApprovals(s.dataDir).length, 0, "request files are cleaned up");

  const records = await s.finish();
  assert.deepEqual(records.map((r) => r.type), ["genesis", "intent", "approval", "result", "session_end"]);
  assert.deepEqual((records[1] as IntentRecord).guard, { decision: "require_approval", rule_id: "confirm-rm" });
  const approval = records[2] as ApprovalRecord;
  assert.equal(approval.decision, "approved");
  assert.equal(approval.decided_by, "test:alice");
  assert.equal(approval.intent_seq, 1);
  assert.equal((records[3] as ResultRecord).status, "ok");
  assert.equal((records.at(-1) as SessionEndRecord).counts.approvals, 1);
});

test("require_approval + denied: blocked, with the reviewer and reason", async () => {
  const s = await startSession();
  const call = s.client.callTool({ name: "tools__echo", arguments: { text: "rm -rf ./data" } });
  const [req] = await waitForPending(s.dataDir);
  decideApproval(s.dataDir, req!.id, "denied", { decidedBy: "test:bob", reason: "that is production data" });

  const res = await call;
  assert.equal(res.isError, true);
  assert.match(textOf(res), /a human reviewer \(test:bob\) denied this call: that is production data/);

  const records = await s.finish();
  const approval = records[2] as ApprovalRecord;
  assert.deepEqual([approval.decision, approval.decided_by, approval.reason], ["denied", "test:bob", "that is production data"]);
  assert.equal((records[3] as ResultRecord).status, "blocked");
  assert.deepEqual((records.at(-1) as SessionEndRecord).counts, { intents: 1, results: 1, blocked: 1, approvals: 1 });
});

test("require_approval + nobody answers: blocked after the timeout", async () => {
  const s = await startSession({ approvalTimeoutMs: 400 });
  const res = await s.client.callTool({ name: "tools__echo", arguments: { text: "rm -rf ./data" } });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /no human approved this call in time/);
  assert.throws(() => decideApproval(s.dataDir, `${s.proxy.sessionId}-1`, "approved"), /no pending approval/);

  const records = await s.finish();
  const approval = records[2] as ApprovalRecord;
  assert.equal(approval.decision, "timeout");
  assert.equal(approval.decided_by, "system:timeout");
  assert.equal((records[3] as ResultRecord).status, "blocked");
});

test("an evaluator error fails closed", async () => {
  const s = await startSession();
  const res = await s.client.callTool({ name: "tools__crash", arguments: {} });
  assert.equal(res.isError, true, "blocked, not forwarded (forwarding would have raised a JSON-RPC error)");
  assert.match(textOf(res), /guard-error/);
  const records = await s.finish();
  assert.deepEqual((records[1] as IntentRecord).guard, { decision: "deny", rule_id: "guard-error" });
});

test("loadGuard: no policy yet means allow-all, but a configured policy file that is missing refuses to start", async () => {
  const dir = tmp("abb-loadguard-");
  assert.equal(await loadGuard(parseConfig({ servers: { t: { transport: "stdio", command: "x" } } }, dir)), allowAll);
  // Default location (<data dir>/policies/rules.yaml) with no rules approved yet: allow-all.
  assert.equal(await loadGuard(parseConfig({ servers: { t: { transport: "stdio", command: "x" } } }, dir), dir), allowAll);
  // Explicitly configured but missing (typo, unmounted volume): fail closed.
  await assert.rejects(
    loadGuard(parseConfig({ servers: { t: { transport: "stdio", command: "x" } }, policy_file: "missing.yaml" }, dir)),
    /is configured but does not exist/,
  );

  writeFileSync(join(dir, "rules.yaml"), "version: 1\nrules: []\n");
  const withPolicy = parseConfig({ servers: { t: { transport: "stdio", command: "x" } }, policy_file: "rules.yaml" }, dir);
  const guardModule = (await import("@abb/guard")) as Record<string, unknown>;
  if (typeof guardModule.createGuardEvaluator === "function") {
    const evaluator = await loadGuard(withPolicy);
    assert.equal(typeof evaluator.evaluate, "function", "B's evaluator is loaded");
  } else {
    await assert.rejects(loadGuard(withPolicy), /does not export createGuardEvaluator/);
  }
});
