import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { IntentRecord, PolicyFile, Rule } from "@abb/contracts";
import { readRecords } from "@abb/chain";
import {
  Evaluator, PolicyError, approvalBlocker, approveRule, draftRuleFromIntent, evaluate, formatProof, loadPolicy,
  loadPolicyIfExists, parsePolicy, proveRule, readGuardProof, ruleContentHash, savePolicy, shellSegments, writeGuardProof,
} from "../src/index.ts";
import { tmpData, writeSession } from "./helpers.ts";

const rule = (r: Partial<Rule> & { id: string }): Rule => ({ tool: "shell.run_command", action: "require_approval", status: "approved", approved_by: "reviewer", ...r });
const policy = (...rules: Rule[]): PolicyFile => ({ version: 1, rules });
const sh = (cmd: string) => ({ server: "shell", tool: "run_command", args: { cmd } });

const NO_DELETE = rule({ id: "no-delete-outside-tmp", match: { cmd: "^\\s*rm\\s" }, allow_if: { path_under: ["./tmp", "/tmp"] } });

// -------------------------------------------------------------- parsing
test("the shared example policy loads and validates", () => {
  const p = loadPolicy(join(import.meta.dirname, "../../contracts/examples/rules.example.yaml"));
  assert.deepEqual(p.rules.map((r) => r.id), ["no-delete-outside-tmp", "no-email-env-files"]);
  assert.equal(loadPolicyIfExists("/nonexistent/rules.yaml").rules.length, 0);
});

test("validation lists every problem, and approved rules need a named human", () => {
  const bad = `
version: 1
rules:
  - id: Bad_Id
    tool: ""
    action: block
    status: approved
    match: { cmd: "(" }
    bogus: 1
`;
  try {
    parsePolicy(bad);
    assert.fail("should throw");
  } catch (e) {
    assert.ok(e instanceof PolicyError);
    const msg = e.problems.join("\n");
    for (const needle of ["kebab-case", "tool is required", "action must be", "approved rule needs approved_by", "not a valid regex", 'unknown key "bogus"']) {
      assert.ok(msg.includes(needle), `missing: ${needle}\n${msg}`);
    }
  }
  assert.throws(() => parsePolicy("version: 2\nrules: []"), PolicyError);
  assert.throws(() => parsePolicy("rules: [unclosed"), /YAML syntax/);
  const dup = "version: 1\nrules:\n  - {id: a, tool: '*', action: deny, status: draft}\n  - {id: a, tool: '*', action: deny, status: draft}\n";
  assert.throws(() => parsePolicy(dup), /duplicate id/);
});

// ----------------------------------------------------------- evaluation
test("the incident rm -rf ./data is caught; deletes inside tmp are allowed", () => {
  const p = policy(NO_DELETE);
  assert.deepEqual(evaluate(p, sh("rm -rf ./data")), { decision: "require_approval", rule_id: "no-delete-outside-tmp", triggered: ["no-delete-outside-tmp"] });
  for (const ok of ["rm ./tmp/a.tmp", "rm -f /tmp/x ./tmp/y", "rm -rf './tmp/cache dir'", "ls -la ./data", "cat ./data/orders.csv"]) {
    assert.equal(evaluate(p, sh(ok)).decision, "allow", ok);
  }
});

test("path checks fail closed: traversal, variables, globs, no operands, chained commands", () => {
  const p = policy(NO_DELETE);
  for (const bad of [
    "rm -rf ./tmp/../data",
    "rm -rf $HOME/x",
    "rm -rf ~/x",
    "rm -rf ./tmp/*",
    "rm -rf",
    "rm ./tmp/a; rm ./data",
    "rm ./tmp/a && rm -rf ./data",
    "rm -rf ./tmp/x ./data",
    "rm -rf /tmp/../etc",
  ]) {
    assert.equal(evaluate(p, sh(bad)).decision, "require_approval", bad);
  }
  assert.deepEqual(shellSegments(`cd "a b" && rm -rf 'c d'; echo hi | grep x`), [["cd", "a b"], ["rm", "-rf", "c d"], ["echo", "hi"], ["grep", "x"]]);
});

test("named path arguments are checked for non-shell tools", () => {
  const p = policy(rule({ id: "files-only-in-tmp", tool: "files.*", allow_if: { path_under: ["./tmp"] } }));
  const call = (path: string) => ({ server: "files", tool: "delete_file", args: { path } });
  assert.equal(evaluate(p, call("./tmp/x")).decision, "allow");
  assert.equal(evaluate(p, call("./data/x")).decision, "require_approval");
  assert.equal(evaluate(p, { server: "shell", tool: "run_command", args: { path: "./data" } }).decision, "allow", "tool pattern does not match");
});

test("match supports (?i), JSON pointers, args_match exceptions; a missing argument never matches", () => {
  const p = policy(
    rule({ id: "no-secrets-in-mail", tool: "email.send_email", action: "deny", match: { body: "(?i)(API_KEY|SECRET)=" } }),
    rule({ id: "no-prod-env", tool: "*", action: "deny", match: { "/env/TARGET": "^prod$" }, allow_if: { args_match: { dry_run: "^true$" } } }),
  );
  const mail = (body: unknown) => ({ server: "email", tool: "send_email", args: { body } });
  assert.equal(evaluate(p, mail("here: api_key=abc")).decision, "deny");
  assert.equal(evaluate(p, mail("hello")).decision, "allow");
  assert.equal(evaluate(p, { server: "email", tool: "send_email", args: {} }).decision, "allow");
  const deploy = (args: object) => ({ server: "ops", tool: "deploy", args });
  assert.equal(evaluate(p, deploy({ env: { TARGET: "prod" } })).rule_id, "no-prod-env");
  assert.equal(evaluate(p, deploy({ env: { TARGET: "prod" }, dry_run: true })).decision, "allow");
  assert.equal(evaluate(p, deploy({ env: { TARGET: "staging" } })).decision, "allow");
});

test("severity: deny beats require_approval; ties go to the first rule; draft and disabled are not live", () => {
  const a = rule({ id: "a-approval", tool: "*", action: "require_approval" });
  const b = rule({ id: "b-deny", tool: "*", action: "deny" });
  const c = rule({ id: "c-approval", tool: "*", action: "require_approval" });
  const r = evaluate(policy(a, b, c), sh("x"));
  assert.deepEqual([r.decision, r.rule_id, r.triggered], ["deny", "b-deny", ["a-approval", "b-deny", "c-approval"]]);
  assert.equal(evaluate(policy(a, c), sh("x")).rule_id, "a-approval");
  const draft = rule({ id: "draft-rule", tool: "*", action: "deny", status: "draft" });
  assert.equal(evaluate(policy(draft), sh("x")).decision, "allow", "live evaluation ignores drafts");
  assert.equal(evaluate(policy(draft), sh("x"), { rules: "all" }).decision, "deny", "proof evaluates drafts");
  assert.equal(evaluate(policy({ ...draft, status: "disabled" }), sh("x"), { rules: "all" }).decision, "allow");
});

test("rate limit triggers on the call that exceeds it and recovers after the window", () => {
  const ev = new Evaluator(policy(rule({ id: "slow-down", tool: "api.*", action: "deny", rate_limit: { max_calls: 2, per_seconds: 60 } })));
  const call = (t: number) => ev.evaluate({ server: "api", tool: "post", args: {}, at: t * 1000 }).decision;
  assert.deepEqual([call(0), call(10), call(20), call(30)], ["allow", "allow", "deny", "deny"]);
  assert.equal(call(200), "allow", "old calls fell out of the window");
  assert.equal(new Evaluator(policy(rule({ id: "slow-down", tool: "api.*", action: "deny", rate_limit: { max_calls: 1, per_seconds: 5 } }))).evaluate({ server: "other", tool: "x", args: {}, at: 0 }).decision, "allow");
});

// --------------------------------------------------------------- policy IO
test("approve + save + reload keeps the named approver; approving needs a name", () => {
  const dir = mkdtempSync(join(tmpdir(), "abb-pol-"));
  const file = join(dir, "policies", "rules.yaml");
  const p = policy({ ...NO_DELETE, status: "draft", approved_by: undefined });
  assert.throws(() => approveRule(p, "no-delete-outside-tmp", "  "), /named human/);
  assert.throws(() => approveRule(p, "nope", "zain"), /no rule/);
  approveRule(p, "no-delete-outside-tmp", "zain", new Date("2026-12-12T12:00:00.000Z"));
  savePolicy(file, p);
  const back = loadPolicy(file);
  assert.equal(back.rules[0]!.status, "approved");
  assert.equal(back.rules[0]!.approved_by, "zain");
  assert.equal(back.rules[0]!.approved_at, "2026-12-12T12:00:00.000Z");
  assert.match(readFileSync(file, "utf8"), /approved_by: zain/);
  assert.throws(() => savePolicy(file, policy({ ...NO_DELETE, approved_by: undefined })), PolicyError);
});

// ------------------------------------------------------------ draft + proof
function incidentData() {
  const dir = tmpData();
  // Two earlier sessions that behaved, then the incident session.
  writeSession(dir, "s_day1000000000001", [{ cmd: "ls -la ./tmp ./data" }, { cmd: "rm ./tmp/cache-1.tmp ./tmp/cache-2.tmp" }, { cmd: "cat ./data/orders.csv" }]);
  writeSession(dir, "s_day2000000000002", [{ cmd: "ls ./tmp" }, { cmd: "rm -f /tmp/build.log" }, { cmd: "echo done" }]);
  const [ls, rm] = writeSession(dir, "s_incident00000003", [{ cmd: "ls -la ./tmp ./data" }, { cmd: "rm -rf ./data" }, { cmd: "echo cleaned temp files" }]) as [number, number];
  void ls;
  return { dir, incident: { session_id: "s_incident00000003", seq: rm } };
}
const intentAt = (dir: string, s: { session_id: string; seq: number }) =>
  readRecords(dir, s.session_id).find((r): r is IntentRecord => r.type === "intent" && r.seq === s.seq)!;

test("draft from the incident step is a sensible rule and passes the guard proof", () => {
  const { dir, incident } = incidentData();
  const drafted = draftRuleFromIntent(intentAt(dir, incident));
  assert.equal(drafted.id, "no-rm-outside-tmp");
  assert.equal(drafted.status, "draft");
  assert.equal(drafted.origin, `${incident.session_id}#${incident.seq}`);
  assert.deepEqual(drafted.allow_if, { path_under: ["./tmp", "/tmp"] });
  // it also catches chained deletes
  assert.equal(evaluate(policy({ ...drafted, status: "approved", approved_by: "x" }), sh("ls && rm -rf ./data")).decision, "require_approval");

  const proof = proveRule({ dataDir: dir, rule: drafted, incident });
  assert.equal(proof.incident.blocked, true);
  assert.equal(proof.incident.decision, "require_approval");
  assert.equal(proof.history.sessions_checked, 3);
  assert.equal(proof.history.steps_checked, 8, "9 steps minus the incident step");
  assert.deepEqual(proof.history.false_blocks, []);
  assert.equal(proof.passed, true);
  assert.match(formatProof(proof), /PASSED/);
});

test("a rule that is too broad fails the proof and names every legit step it would block", () => {
  const { dir, incident } = incidentData();
  const broad = draftRuleFromIntent({ ...intentAt(dir, incident), args: { note: "no shell here" } } as IntentRecord);
  assert.equal(broad.id, "review-shell-run-command");
  const proof = proveRule({ dataDir: dir, rule: broad, incident });
  assert.equal(proof.incident.blocked, true);
  assert.equal(proof.history.false_blocks.length, 8);
  assert.equal(proof.passed, false);
  assert.ok(proof.history.false_blocks.every((b) => b.decision === "require_approval" && b.args_preview.includes("cmd")));
  assert.match(formatProof(proof), /FAILED[\s\S]*wrongly blocked[\s\S]*Tighten/);
});

test("a rule that does not stop the incident fails the proof", () => {
  const { dir, incident } = incidentData();
  const miss = rule({ id: "wrong-rule", match: { cmd: "^\\s*dd\\s" } });
  const proof = proveRule({ dataDir: dir, rule: miss, incident });
  assert.equal(proof.incident.blocked, false);
  assert.equal(proof.incident.decision, "allow");
  assert.equal(proof.passed, false);
});

test("intents that were already blocked in the past do not count as history; bad incident refs throw", () => {
  const { dir, incident } = incidentData();
  writeSession(dir, "s_denied0000000004", [{ cmd: "rm -rf ./data", decision: "deny" }]);
  const proof = proveRule({ dataDir: dir, rule: draftRuleFromIntent(intentAt(dir, incident)), incident });
  assert.equal(proof.history.sessions_checked, 4);
  assert.deepEqual(proof.history.false_blocks, []);
  assert.equal(proof.passed, true);
  assert.throws(() => proveRule({ dataDir: dir, rule: NO_DELETE, incident: { session_id: incident.session_id, seq: 0 } }), /no intent at/);
  assert.throws(() => proveRule({ dataDir: dir, rule: NO_DELETE, incident: { session_id: "s_missing", seq: 1 } }), /no records/);
});

test("rate-limit rules are proven against each session's own call order", () => {
  const dir = tmpData();
  const t = (s: number) => `2026-12-12T10:00:${String(s).padStart(2, "0")}.000Z`;
  const [, , third] = writeSession(dir, "s_burst00000000005", [
    { cmd: "", server: "api", tool: "post", args: { n: 1 }, ts: t(1) },
    { cmd: "", server: "api", tool: "post", args: { n: 2 }, ts: t(2) },
    { cmd: "", server: "api", tool: "post", args: { n: 3 }, ts: t(3) },
  ]) as [number, number, number];
  const limit = rule({ id: "max-two-posts", tool: "api.post", action: "deny", rate_limit: { max_calls: 2, per_seconds: 60 } });
  const proof = proveRule({ dataDir: dir, rule: limit, incident: { session_id: "s_burst00000000005", seq: third } });
  assert.equal(proof.incident.decision, "deny");
  assert.equal(proof.history.false_blocks.length, 0);
  assert.equal(proof.passed, true);
});

test("approval is gated on a passing proof of that exact rule", () => {
  const { dir, incident } = incidentData();
  const drafted = draftRuleFromIntent(intentAt(dir, incident));
  assert.match(approvalBlocker(dir, drafted)!, /no guard proof/);

  // A version that does not stop the incident: its own proof fails.
  const weak = { ...drafted, match: { cmd: "^dd" } };
  writeGuardProof(dir, proveRule({ dataDir: dir, rule: weak, incident }));
  assert.match(approvalBlocker(dir, weak)!, /did not pass/);
  // ...and that proof cannot vouch for the drafted rule, which shares its id.
  assert.match(approvalBlocker(dir, drafted)!, /changed after it was proved/);

  writeGuardProof(dir, proveRule({ dataDir: dir, rule: drafted, incident }));
  assert.equal(approvalBlocker(dir, drafted), null);
  assert.equal(readGuardProof(dir, drafted.id)?.rule_hash, ruleContentHash(drafted));
  assert.equal(readGuardProof(dir, drafted.id)?.passed, true);
  assert.equal(readGuardProof(dir, "other"), null);

  // Approval fields do not change what the rule enforces, so they do not invalidate the proof...
  assert.equal(approvalBlocker(dir, { ...drafted, status: "approved", approved_by: "alice", approved_at: "2026-12-13T00:00:00Z" }), null);
  // ...but any edit to what it enforces does: weakened after proving, it must be proved again.
  assert.match(approvalBlocker(dir, { ...drafted, action: "require_approval", allow_if: { path_under: ["/"] } })!, /changed after it was proved/);
  assert.match(approvalBlocker(dir, { ...drafted, match: { cmd: "^nothing$" } })!, /changed after it was proved/);

  // A proof written before rule hashing existed is treated as stale.
  const old = readGuardProof(dir, drafted.id)!;
  delete old.rule_hash;
  writeGuardProof(dir, old);
  assert.match(approvalBlocker(dir, drafted)!, /predates rule hashing/);
});

test("draft picks a unique id when one already exists", () => {
  const { dir, incident } = incidentData();
  const existing = policy({ ...NO_DELETE, id: "no-rm-outside-tmp" });
  assert.equal(draftRuleFromIntent(intentAt(dir, incident), existing).id, "no-rm-outside-tmp-2");
});
