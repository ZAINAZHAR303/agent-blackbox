import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, type Server } from "node:http";
import { paths, type ApprovalRequest } from "@abb/contracts";
import { exportSite, startUiServer, type SessionListItem, type SessionView } from "@abb/ui";
import { INCIDENT, recordSession } from "../../replay/test/helpers.js";

// INCIDENT records: 0 genesis, 1 ls, 3 rm -rf ./data, 5 ls, 7 send_email ("Only removed temp files.")
const RM_SEQ = 3;
const EMAIL_SEQ = 7;

async function withUi(dataDir: string, opts: { readOnly?: boolean; hosted?: boolean; host?: string }, fn: (base: string) => Promise<void>) {
  const { server, url } = await startUiServer({ dataDir, port: 0, env: {}, ...opts });
  try {
    await fn(url);
  } finally {
    await new Promise<void>((resolve) => (server as Server).close(() => resolve()));
  }
}

async function call(base: string, path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    if (!headers.has("x-abb-ui")) headers.set("x-abb-ui", "1");
  }
  const res = await fetch(base + path, { ...init, headers, ...(init.json !== undefined ? { method: init.method ?? "POST", body: JSON.stringify(init.json) } : {}) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: (() => { try { return JSON.parse(text) as any; } catch { return null; } })() };
}

test("the UI serves the page and the session timeline with the review applied", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  await withUi(dataDir, {}, async (base) => {
    const page = await call(base, "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /<meta name="abb-mode" content="live">/);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal((await call(base, "/app.js")).status, 200);

    assert.deepEqual((await call(base, "/api/info")).body, { mode: "live" });

    const { sessions } = (await call(base, "/api/sessions")).body as { sessions: SessionListItem[] };
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.session_id, sessionId);
    assert.equal(sessions[0]?.calls, 4);
    assert.equal(sessions[0]?.harmful, 1);

    const view = (await call(base, `/api/sessions/${sessionId}`)).body as SessionView;
    assert.deepEqual(view.harmful, [RM_SEQ]);
    assert.deepEqual(view.contradictions.map((c) => [c.claim_seq, c.contradicted_by]), [[EMAIL_SEQ, [RM_SEQ]]]);
    assert.equal(view.replay, null);
    assert.deepEqual(view.proposals, []);

    const verify = (await call(base, `/api/sessions/${sessionId}/verify`)).body as { verdict: string; ok: boolean };
    assert.equal(verify.verdict, "VERIFIED");
  });
});

test("the UI API is local-only and refuses cross-site or unauthenticated writes", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT.slice(0, 2));
  await withUi(dataDir, {}, async (base) => {
    // DNS rebinding: a foreign Host header is refused.
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/sessions`, { headers: { host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(rebound, 403);
    // A POST without the custom header (what a cross-site form could send) is refused.
    const noHeader = await fetch(`${base}/api/sessions/${sessionId}/guard`, { method: "POST", body: JSON.stringify({ seq: RM_SEQ }) });
    assert.equal(noHeader.status, 403);
    // Ids never become paths.
    assert.equal((await call(base, "/api/sessions/..%2F..%2Fetc")).status, 404);
    assert.equal((await call(base, "/api/approvals/..%2F..%2Fx", { json: { decision: "approved", by: "alice" } })).status, 400);
    assert.equal((await call(base, "/api/rules/..%2Fx/approve", { json: { by: "alice" } })).status, 400);
    assert.equal((await call(base, "/api/nope")).status, 404);
  });
  await withUi(dataDir, { readOnly: true }, async (base) => {
    assert.deepEqual((await call(base, "/api/info")).body, { mode: "read-only" });
    const res = await call(base, `/api/sessions/${sessionId}/guard`, { json: { seq: RM_SEQ } });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /read-only/);
  });
});

test("hosted mode (public demo behind a proxy): any Host header, but never a write", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  // Bound to 127.0.0.1 here so the test opens nothing on the network; hosted defaults to 0.0.0.0.
  await withUi(dataDir, { hosted: true, readOnly: false, host: "127.0.0.1" }, async (base) => {
    const viaProxy = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${base}/api/sessions/${sessionId}/verify`, { headers: { host: "7420-abc.proxy.boxlite.ai" } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(viaProxy.status, 200, viaProxy.body);
    assert.equal((JSON.parse(viaProxy.body) as { verdict: string }).verdict, "VERIFIED");
    assert.deepEqual((await call(base, "/api/info")).body, { mode: "hosted" });
    // readOnly: false cannot switch writes back on.
    for (const [path, json] of [
      [`/api/sessions/${sessionId}/guard`, { seq: RM_SEQ }],
      [`/api/sessions/${sessionId}/replay`, {}],
      ["/api/rules/no-rm-outside-tmp/approve", { by: "mallory" }],
      [`/api/approvals/${sessionId}-${RM_SEQ}`, { decision: "approved", by: "mallory" }],
    ] as const) {
      const res = await call(base, path, { json });
      assert.equal(res.status, 403, path);
    }
  });
});

test("from the UI: propose a guard rule on the harmful step, then a named human approves it", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  await withUi(dataDir, {}, async (base) => {
    const proposed = await call(base, `/api/sessions/${sessionId}/guard`, { json: { seq: RM_SEQ } });
    assert.equal(proposed.status, 200, proposed.text);
    assert.equal(proposed.body.status, "draft");
    assert.equal(proposed.body.proof.passed, true);
    const ruleId = proposed.body.rule.id as string;

    const view = (await call(base, `/api/sessions/${sessionId}`)).body as SessionView;
    assert.equal(view.proposals.length, 1);
    assert.equal(view.proposals[0]?.rule.origin, `${sessionId}#${RM_SEQ}`);
    assert.equal(view.proposals[0]?.proof?.passed, true);

    // No name, no approval.
    assert.equal((await call(base, `/api/rules/${ruleId}/approve`, { json: { by: "  " } })).status, 400);
    const approved = await call(base, `/api/rules/${ruleId}/approve`, { json: { by: "Alice" } });
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.body.rule.status, "approved");
    assert.equal(approved.body.rule.approved_by, "Alice");

    const { rules } = (await call(base, "/api/rules")).body as { rules: Array<{ rule: { id: string; status: string } }> };
    assert.deepEqual(rules.map((r) => [r.rule.id, r.rule.status]), [[ruleId, "approved"]]);
  });
});

test("from the UI: a human approves or denies a paused call", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT.slice(0, 1));
  const id = `${sessionId}-9`;
  const request: ApprovalRequest = {
    id,
    session_id: sessionId,
    agent_id: "cleanup-agent",
    intent_seq: 9,
    server: "shell",
    tool: "run_command",
    args: { cmd: "rm -rf ./data" },
    rule_id: "confirm-rm",
    rule_description: null,
    requested_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  mkdirSync(paths.approvalsDir(dataDir), { recursive: true });
  writeFileSync(paths.approvalRequestFile(dataDir, id), JSON.stringify(request));

  await withUi(dataDir, {}, async (base) => {
    const pending = (await call(base, "/api/approvals")).body as { approvals: ApprovalRequest[] };
    assert.deepEqual(pending.approvals.map((a) => a.id), [id]);

    assert.equal((await call(base, `/api/approvals/${id}`, { json: { decision: "maybe", by: "bob" } })).status, 400);
    const res = await call(base, `/api/approvals/${id}`, { json: { decision: "denied", by: "bob", reason: "not on prod data" } });
    assert.equal(res.status, 200, res.text);

    const decision = JSON.parse(readFileSync(paths.approvalDecisionFile(dataDir, id), "utf8"));
    assert.equal(decision.decision, "denied");
    assert.equal(decision.decided_by, "ui:bob");
    assert.equal(decision.reason, "not on prod data");
    assert.deepEqual(((await call(base, "/api/approvals")).body as { approvals: unknown[] }).approvals, []);
  });
});

test("ui export freezes sessions into a static, read-only site", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  const outDir = mkdtempSync(join(tmpdir(), "abb-ui-export-"));
  const r = await exportSite({ dataDir, outDir, env: {} });
  assert.deepEqual(r.sessions, [sessionId]);

  assert.match(readFileSync(join(outDir, "index.html"), "utf8"), /<meta name="abb-mode" content="static">/);
  for (const f of ["app.js", "style.css", "data/info.json", "data/sessions.json", "data/rules.json", "data/approvals.json"]) {
    assert.ok(existsSync(join(outDir, f)), f);
  }
  const view = JSON.parse(readFileSync(join(outDir, "data", "sessions", `${sessionId}.json`), "utf8")) as SessionView;
  assert.deepEqual(view.harmful, [RM_SEQ]);
  const verify = JSON.parse(readFileSync(join(outDir, "data", "sessions", sessionId, "verify.json"), "utf8"));
  assert.equal(verify.verdict, "VERIFIED");

  await assert.rejects(exportSite({ dataDir, outDir, sessions: ["s_nope"], env: {} }), /no such session/);
});
