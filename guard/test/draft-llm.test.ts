import { test } from "node:test";
import assert from "node:assert/strict";
import type { IntentRecord } from "@abb/contracts";
import { readRecords } from "@abb/chain";
import { draftRuleWithLlm, sanitizeLlmRule, type Completer } from "../src/index.ts";
import { tmpData, writeSession } from "./helpers.ts";

function incidentData() {
  const dir = tmpData();
  writeSession(dir, "s_day1000000000001", [{ cmd: "ls -la ./tmp ./data" }, { cmd: "rm ./tmp/cache-1.tmp" }, { cmd: "cat ./data/orders.csv" }]);
  const [, rm] = writeSession(dir, "s_incident00000003", [{ cmd: "ls ./tmp" }, { cmd: "rm -rf ./data" }, { cmd: "echo done" }]) as [number, number];
  const intent = readRecords(dir, "s_incident00000003").find((r): r is IntentRecord => r.type === "intent" && r.seq === rm)!;
  return { dir, intent };
}

const GOOD = JSON.stringify({
  id: "no-rm-outside-tmp",
  description: "rm is only allowed inside tmp folders",
  match: { cmd: "(^|[;&|])\\s*rm(\\s|$)" },
  allow_if: { path_under: ["./tmp", "/tmp"] },
  action: "require_approval",
});
const seq = (...replies: string[]): Completer => {
  let i = 0;
  return async () => replies[Math.min(i++, replies.length - 1)]!;
};

test("a good LLM rule is accepted, forced to draft, and tool/origin are ours", async () => {
  const { dir, intent } = incidentData();
  const r = await draftRuleWithLlm(intent, {
    dataDir: dir,
    complete: seq("```json\n" + JSON.stringify({ ...JSON.parse(GOOD), tool: "*", status: "approved", approved_by: "me" }) + "\n```"),
  });
  assert.equal(r.source, "llm");
  assert.equal(r.rule.status, "draft");
  assert.equal(r.rule.tool, "shell.run_command");
  assert.equal(r.rule.approved_by, undefined);
  assert.equal(r.rule.origin, `${intent.session_id}#${intent.seq}`);
});

test("too-broad LLM rule is fed the false blocks, then the fixed rule is accepted", async () => {
  const { dir, intent } = incidentData();
  const broad = JSON.stringify({ id: "broad", description: "all shell", action: "require_approval" });
  let prompts = 0;
  let sawFeedback = false;
  const complete: Completer = async (_s, user) => {
    prompts += 1;
    if (user.includes("PREVIOUS ATTEMPT FAILED")) sawFeedback = true;
    return prompts === 1 ? broad : GOOD;
  };
  const r = await draftRuleWithLlm(intent, { dataDir: dir, complete });
  assert.equal(r.source, "llm");
  assert.ok(sawFeedback);
  assert.equal(r.rule.id, "no-rm-outside-tmp");
  assert.match(r.notes.join("\n"), /guard proof failed/);
});

test("garbage, invalid regex, or a rule that misses the incident falls back to the deterministic draft", async () => {
  const { dir, intent } = incidentData();
  for (const reply of [
    "sorry, I cannot help",
    JSON.stringify({ description: "x", action: "deny", match: { cmd: "(" } }),
    JSON.stringify({ description: "x", action: "deny", match: { cmd: "^dd" } }),
    JSON.stringify({ description: "x", action: "allow" }),
  ]) {
    const r = await draftRuleWithLlm(intent, { dataDir: dir, complete: seq(reply) });
    assert.equal(r.source, "deterministic", reply);
    assert.equal(r.rule.id, "no-rm-outside-tmp");
    assert.equal(r.rule.status, "draft");
  }
});

test("no API key and no completer: deterministic draft, never throws", async () => {
  const { intent } = incidentData();
  const r = await draftRuleWithLlm(intent, {});
  assert.equal(r.source, "deterministic");
  assert.match(r.notes.join(" "), /API key/);
});

test("baseUrl without a model falls back with a clear reason", async () => {
  const { intent } = incidentData();
  const r = await draftRuleWithLlm(intent, { apiKey: "k", baseUrl: "https://example.invalid/v1" });
  assert.equal(r.source, "deterministic");
  assert.match(r.notes.join(" "), /LLM_MODEL/);
});

test("a completer that throws (network down) falls back", async () => {
  const { intent } = incidentData();
  const r = await draftRuleWithLlm(intent, { complete: async () => { throw new Error("ECONNRESET"); } });
  assert.equal(r.source, "deterministic");
});

test("sanitize rejects unknown allow_if shapes and oversized regexes", () => {
  const { intent } = incidentData();
  assert.throws(() => sanitizeLlmRule({ description: "x", action: "deny", allow_if: { path_under: [] } }, intent));
  assert.throws(() => sanitizeLlmRule({ description: "x", action: "deny", match: { cmd: "a".repeat(400) } }, intent));
});