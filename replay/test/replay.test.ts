import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { paths, type BlackBoxRecord, type GenesisRecord, type ResultRecord } from "@abb/contracts";
import { canonicalJson, readRecords } from "@abb/chain";
import { DockerProvider, dockerAvailable, replaySession } from "@abb/replay";
import { INCIDENT, localProvider, recordSession } from "./helpers.js";

test("an intact session is reproduced: local tools match, external ones come from the cassette", async () => {
  const { dataDir, sessionId, workspace } = await recordSession(INCIDENT);
  assert.equal(existsSync(`${workspace}/data`), false, "the incident really deleted data/ when recorded");

  const report = await replaySession({ dataDir, sessionId, provider: localProvider });
  assert.equal(report.verdict, "reproduced", JSON.stringify(report, null, 2));
  assert.equal(report.snapshot_verified, true);
  assert.deepEqual(report.steps.map((s) => s.outcome), ["match", "match", "match", "served_from_cassette"]);
  assert.equal(report.first_divergence, null);
  assert.ok(report.steps.every((s) => s.replayed_result_hash === s.recorded_result_hash));
  // The sandbox started from the snapshot (data/ present) and the replay deleted it again.
  assert.ok(report.workspace_after !== null && !report.workspace_after.includes("./data"), report.workspace_after ?? "");
  assert.ok(existsSync(paths.replayReportFile(dataDir, report.replay_id)), "the report is saved");
});

test("a recorded result that was edited diverges, and the cause is named", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  // Someone rewrites the stored output of `ls ./tmp ./data` (seq 2) to hide that data/ existed.
  const blobRecord = readRecords(dataDir, sessionId).find((r): r is ResultRecord => r.type === "result")!;
  const blobFile = paths.blobFile(dataDir, blobRecord.result_blob!);
  const forged = { content: [{ type: "text", text: "./tmp:\ncache.tmp\n[exit code 0]" }], isError: false };
  writeFileSync(blobFile, canonicalJson(forged));
  const file = paths.recordsFile(dataDir, sessionId);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as BlackBoxRecord);
  const target = lines[blobRecord.seq] as ResultRecord;
  target.preview = "./tmp:\ncache.tmp\n[exit code 0]";
  target.result_hash = "sha256:" + "f".repeat(64) as `sha256:${string}`;
  writeFileSync(file, lines.map((l) => canonicalJson(l)).join("\n") + "\n");

  const report = await replaySession({ dataDir, sessionId, provider: localProvider });
  assert.equal(report.verdict, "diverged");
  assert.equal(report.first_divergence?.intent_seq, blobRecord.intent_seq);
  assert.equal(report.first_divergence?.likely_cause, "tampered_result");
  assert.match(report.first_divergence?.replayed_preview ?? "", /customers\.csv/, "the replay shows what was really there");
  assert.equal(report.steps[0]!.outcome, "diverged");
  assert.equal(report.steps[1]!.outcome, "match", "later steps are still checked");
});

test("a session whose snapshot was swapped cannot be replayed", async () => {
  const { dataDir, sessionId } = await recordSession(INCIDENT.slice(0, 1));
  const genesis = readRecords(dataDir, sessionId)[0] as GenesisRecord;
  writeFileSync(paths.blobFile(dataDir, genesis.workspace.snapshot_blob!), "not the original snapshot");
  const report = await replaySession({ dataDir, sessionId, provider: localProvider });
  assert.equal(report.verdict, "failed");
  assert.match(report.error ?? "", /snapshot is missing or does not match/);
  assert.equal(report.sandbox_id, null, "no sandbox is started for an untrusted snapshot");
});

test("Docker: a session recorded here replays byte for byte in a fresh Linux container", async (t) => {
  if (!(await dockerAvailable())) {
    t.skip("Docker is not running");
    return;
  }
  const { dataDir, sessionId } = await recordSession(INCIDENT);
  const report = await replaySession({ dataDir, sessionId, provider: new DockerProvider("python:3.12-slim"), ttlSeconds: 300 });
  assert.equal(report.verdict, "reproduced", JSON.stringify(report, null, 2));
  assert.equal(report.runtime, "docker");
  assert.equal(report.snapshot_verified, true);
  assert.deepEqual(report.steps.map((s) => s.outcome), ["match", "match", "match", "served_from_cassette"]);
});
