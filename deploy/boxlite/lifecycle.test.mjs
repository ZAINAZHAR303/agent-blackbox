import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { withRestrictedOutbound } from "./lifecycle.mjs";

const restricted = { mode: "enabled", allowNet: ["*.boxlite.ai", "boxlite.ai"] };

test("service startup heredoc delimiters remain valid POSIX shell", () => {
  const source = readFileSync(new URL("./deploy.mjs", import.meta.url), "utf8");
  const start = source.indexOf("`cat > /app/viewer.sh <<'EOS'") + 1;
  assert.ok(start > 0);
  const end = source.indexOf("`);", start);
  assert.ok(end > start);
  const script = source.slice(start, end);
  assert.equal((script.match(/^EOS$/gm) ?? []).length, 3);
  assert.equal((script.match(/^ +EOS$/gm) ?? []).length, 0);
  const parsed = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.equal(parsed.stderr, "");
});

function fixture({ openError, restoreError } = {}) {
  const events = [];
  const box = { network: { async updateOutbound(policy) {
    const phase = policy.allowNet ? "restore" : "open";
    events.push({ phase, policy });
    if (phase === "open" && openError !== undefined) throw openError;
    if (phase === "restore" && restoreError !== undefined) throw restoreError;
  } } };
  return { box, events };
}

test("successful setup restores the allowlist before returning its result", async () => {
  const { box, events } = fixture();
  const result = await withRestrictedOutbound(box, async () => { events.push({ phase: "setup" }); return 42; });
  assert.equal(result, 42);
  assert.deepEqual(events.map(e => e.phase), ["open", "setup", "restore"]);
  assert.deepEqual(events.at(-1).policy, restricted);
});

test("failed setup restores the allowlist and preserves the original failure", async () => {
  const { box, events } = fixture();
  const failure = new Error("installation failed");
  await assert.rejects(withRestrictedOutbound(box, async () => { throw failure; }), error => error === failure);
  assert.deepEqual(events.map(e => e.phase), ["open", "restore"]);
  assert.deepEqual(events.at(-1).policy, restricted);
});

test("an ambiguous failure while enabling outbound still attempts restoration", async () => {
  const failure = new Error("connection lost after request");
  const { box, events } = fixture({ openError: failure });
  let setupCalled = false;
  await assert.rejects(withRestrictedOutbound(box, async () => { setupCalled = true; }), error => error === failure);
  assert.equal(setupCalled, false);
  assert.deepEqual(events.map(e => e.phase), ["open", "restore"]);
});

test("restoration failure rejects an otherwise successful deployment", async () => {
  const failure = new Error("restore failed");
  const { box } = fixture({ restoreError: failure });
  await assert.rejects(withRestrictedOutbound(box, async () => "done"), error => error === failure);
});

test("both failures remain available when setup and restoration fail", async () => {
  const setupFailure = new Error("setup failed");
  const restoreFailure = new Error("restore failed");
  const { box } = fixture({ restoreError: restoreFailure });
  await assert.rejects(withRestrictedOutbound(box, async () => { throw setupFailure; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [setupFailure, restoreFailure]);
    return true;
  });
});

test("synchronous setup exceptions also restore the policy", async () => {
  const { box, events } = fixture();
  const failure = new Error("synchronous setup failure");
  await assert.rejects(withRestrictedOutbound(box, () => { throw failure; }), error => error === failure);
  assert.deepEqual(events.at(-1).policy, restricted);
});

test("falsy thrown values are retained when restoration also fails", async () => {
  const restoreFailure = new Error("restore failed");
  const { box } = fixture({ restoreError: restoreFailure });
  await assert.rejects(withRestrictedOutbound(box, async () => { throw null; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [null, restoreFailure]);
    return true;
  });
});

test("completion waits for the asynchronous restoration request", async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let completed = false;
  let restoreStarted = false;
  const box = { network: { async updateOutbound(policy) {
    if (policy.allowNet) { restoreStarted = true; await waiting; }
  } } };
  const result = withRestrictedOutbound(box, async () => 7).then(value => { completed = true; return value; });
  while (!restoreStarted) await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  release();
  assert.equal(await result, 7);
});
