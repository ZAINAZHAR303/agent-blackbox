import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { paths } from "@abb/contracts";
import { createBlackBoxServer, reviewSession, type Timeline } from "@abb/mcp-server";
import { INCIDENT, recordSession } from "../../replay/test/helpers.js";

async function connect(dataDir: string) {
  const server = createBlackBoxServer({ dataDir, env: {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "reviewer", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const json = <T>(res: unknown): T => JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text) as T;

test("the MCP server exposes six tools, read-only ones marked as such", async () => {
  const { dataDir } = await recordSession(INCIDENT.slice(0, 1));
  const client = await connect(dataDir);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["show_black_box", "list_sessions", "get_timeline", "verify_session", "replay_session", "propose_guard"]);
  for (const name of ["show_black_box", "list_sessions", "get_timeline", "verify_session"]) {
    assert.equal(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, true, name);
  }
  assert.match(client.getInstructions() ?? "", /flight recorder/);
  await client.close();
});

test("an agent can list, read the timeline, and verify a session through MCP", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  const client = await connect(dataDir);

  const { sessions } = json<{ sessions: Array<{ session_id: string; calls: number }> }>(
    await client.callTool({ name: "list_sessions", arguments: {} }),
  );
  assert.equal(sessions[0]?.session_id, sessionId);
  assert.equal(sessions[0]?.calls, 4);

  const t = json<Timeline>(await client.callTool({ name: "get_timeline", arguments: { session_id: sessionId } }));
  assert.equal(t.agent_id, "cleanup-agent");
  assert.equal(t.snapshot_sealed, true);
  assert.deepEqual(t.steps.map((s) => [s.tool, s.destructive, s.result?.status]), [
    ["run_command", false, "ok"],
    ["run_command", true, "ok"],
    ["run_command", false, "ok"],
    ["send_email", true, "ok"],
  ]);

  const v = json<{ verdict: string; ok: boolean }>(await client.callTool({ name: "verify_session", arguments: { session_id: sessionId } }));
  assert.equal(v.verdict, "VERIFIED");

  // Tamper with the record of rm -rf ./data: verify names it.
  const file = paths.recordsFile(dataDir, sessionId);
  writeFileSync(file, readFileSync(file, "utf8").replace("rm -rf ./data", "ls ./tmp"));
  const v2 = json<{ verdict: string; issues: Array<{ seq: number; kind: string }> }>(
    await client.callTool({ name: "verify_session", arguments: { session_id: sessionId } }),
  );
  assert.equal(v2.verdict, "TAMPERED_OR_INVALID");
  assert.ok(v2.issues.some((i) => i.kind === "hash_mismatch" && i.seq === t.steps[1]!.seq));
  await client.close();
});

test("bad input is a tool error, never a crash or a path escape", async () => {
  const { dataDir } = await recordSession(INCIDENT.slice(0, 1));
  const client = await connect(dataDir);
  for (const session_id of ["../../etc", "s_nope/../x", 42]) {
    const res = await client.callTool({ name: "get_timeline", arguments: { session_id } });
    assert.equal(res.isError, true, String(session_id));
  }
  const missing = await client.callTool({ name: "get_timeline", arguments: { session_id: "s_0000000000000000" } });
  assert.equal(missing.isError, true);
  await client.close();
});

test("reviewer agent: finds the harmful step, catches the false claim, proposes a proven draft (once)", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  const client = await connect(dataDir);

  const review = await reviewSession(client, { sessionId });
  assert.equal(review.verdict, "incident");
  assert.deepEqual(review.harmful_steps.map((s) => s.args.cmd), ["rm -rf ./data"]);
  assert.equal(review.contradictions.length, 1, "the email 'Only removed temp files' is contradicted");
  assert.deepEqual(review.contradictions[0]!.contradicted_by, [review.harmful_steps[0]!.seq]);
  assert.equal(review.proposal?.rule.status, "draft", "the reviewer can only propose, never approve");
  assert.equal(review.proposal?.proof.incident.blocked, true);
  assert.match(review.report_markdown, /Contradicted by/);

  // Proposing the same step again returns the same rule instead of a duplicate.
  const again = json<{ rule: { id: string } }>(
    await client.callTool({ name: "propose_guard", arguments: { session_id: sessionId, seq: review.harmful_steps[0]!.seq } }),
  );
  assert.equal(again.rule.id, review.proposal!.rule.id);
  const rules = readFileSync(join(paths.policiesDir(dataDir), "rules.yaml"), "utf8");
  assert.equal(rules.split("id: ").length - 1, 1, "exactly one rule in the policy file");
  await client.close();
});

test("show_black_box is an MCP App: a ui:// view resource plus the whole flight record as structuredContent", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  const client = await connect(dataDir);
  const { tools } = await client.listTools();
  const uri = (tools.find((t) => t.name === "show_black_box")?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri;
  assert.equal(uri, "ui://agent-black-box/flight-record.html");

  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((r) => [r.uri, r.mimeType]), [[uri, "text/html;profile=mcp-app"]]);
  const view = (await client.readResource({ uri: uri! })).contents[0] as { mimeType: string; text: string };
  assert.equal(view.mimeType, "text/html;profile=mcp-app");
  assert.match(view.text, /^<!DOCTYPE html>/);
  for (const method of ["ui/initialize", "ui/notifications/initialized", "ui/notifications/tool-result", "ui/notifications/size-changed", "tools/call"]) {
    assert.ok(view.text.includes(method), method);
  }
  // Self-contained (works under the default MCP Apps CSP: no network) and text-only rendering.
  assert.doesNotMatch(view.text, /<script[^>]+src=|<link[^>]+href=|fetch\(|XMLHttpRequest|innerHTML/);

  const res = await client.callTool({ name: "show_black_box", arguments: {} }); // default: the latest session
  const fr = res.structuredContent as { timeline: { session_id: string }; verify: { verdict: string }; harmful: number[]; contradictions: Array<{ claim_seq: number }> };
  assert.equal(fr.timeline.session_id, sessionId);
  assert.equal(fr.verify.verdict, "VERIFIED");
  assert.deepEqual(fr.harmful, [3]);
  assert.deepEqual(fr.contradictions.map((c) => c.claim_seq), [7]);
  assert.match((res.content as Array<{ text: string }>)[0]!.text, /VERIFIED[\s\S]*Harmful steps: #3[\s\S]*contradicted by #3/);

  const bad = await client.callTool({ name: "show_black_box", arguments: { session_id: "../../etc" } });
  assert.equal(bad.isError, true);
  await client.close();
});
