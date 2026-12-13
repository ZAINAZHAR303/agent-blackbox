import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { paths, type ApprovalDecision, type ApprovalRequest } from "@abb/contracts";
import { cliDecider } from "../src/approvals-cli.ts";

const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");

function pendingRequest(dataDir: string, id = "s_0123456789abcdef-5"): ApprovalRequest {
  const req: ApprovalRequest = {
    id,
    session_id: id.split("-")[0]!,
    agent_id: "cleanup-agent",
    intent_seq: 5,
    server: "shell",
    tool: "run_command",
    args: { cmd: "rm -rf ./data" },
    rule_id: "no-rm-outside-tmp",
    rule_description: null,
    requested_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  const file = paths.approvalRequestFile(dataDir, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(req));
  return req;
}

function blackbox(dataDir: string, ...args: string[]) {
  return spawnSync(process.execPath, ["--conditions=source", "--import", "tsx", cliEntry, ...args], {
    env: { ...process.env, BLACKBOX_DATA_DIR: dataDir },
    encoding: "utf8",
  });
}

test("--by names the human who decided; without it the OS user is used; odd names are refused", () => {
  assert.equal(cliDecider("Zain"), "cli:Zain");
  assert.equal(cliDecider("  Ada Lovelace "), "cli:Ada Lovelace");
  assert.equal(cliDecider(undefined), undefined);
  for (const bad of ["", "   ", "x".repeat(65), "a<script>", "bob\nmallory"]) {
    assert.throws(() => cliDecider(bad), /--by needs a name/, JSON.stringify(bad));
  }
});

test("blackbox deny --by records the named reviewer in the decision file", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-cli-"));
  const req = pendingRequest(dataDir);
  const r = blackbox(dataDir, "deny", req.id, "--by", "Zain", "--reason", "production data");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Denied as Zain: shell\.run_command/);
  const decision = JSON.parse(readFileSync(paths.approvalDecisionFile(dataDir, req.id), "utf8")) as ApprovalDecision;
  assert.equal(decision.decision, "denied");
  assert.equal(decision.decided_by, "cli:Zain");
  assert.equal(decision.reason, "production data");
});

test("blackbox approve with a bare --by is refused and records nothing", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-cli-"));
  const req = pendingRequest(dataDir);
  const r = blackbox(dataDir, "approve", req.id, "--by");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--by needs a name/);
  assert.throws(() => readFileSync(paths.approvalDecisionFile(dataDir, req.id)));
});
