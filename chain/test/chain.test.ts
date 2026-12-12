import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { paths, type Hash } from "@abb/contracts";
import {
  ChainWriter, canonicalJson, decodePublicKey, diffToolDefinitions, generateKeypair, hashRecord,
  signHash, sha256, verifyHashSignature, verifySession, type AnchorEntry,
} from "../src/index.ts";
import { SESSION, buildSession, lines, tmpData, writeLines } from "./helpers.ts";

const verify = (dataDir: string, extra: object = {}) => verifySession({ dataDir, sessionId: SESSION, trustedPublicKey: null, ...extra });
const kinds = (r: ReturnType<typeof verify>) => r.issues.map((i) => `${i.kind}@${i.seq}`);

// ------------------------------------------------------------ canonical JSON
test("canonicalJson sorts keys, drops whitespace and undefined members (RFC 8785)", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"], c: undefined }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson({ "\u20ac": 1, "\r": 2, "1": 3 }), '{"\\r":2,"1":3,"\u20ac":1}');
  assert.equal(canonicalJson([1e21, 0.000001, -0, 1.5]), "[1e+21,0.000001,0,1.5]");
  assert.throws(() => canonicalJson({ n: NaN }));
  assert.throws(() => canonicalJson({ f: () => 1 }));
});

// ------------------------------------------------------------------- keys
test("public key round-trips and signatures verify only with the right key and hash", () => {
  const a = generateKeypair();
  const b = generateKeypair();
  assert.match(a.publicKeyString, /^ed25519:[A-Za-z0-9_-]{43}$/);
  const h = sha256("hello");
  const sig = signHash(h, a.privateKey);
  assert.ok(verifyHashSignature(h, sig, decodePublicKey(a.publicKeyString)));
  assert.ok(!verifyHashSignature(h, sig, b.publicKey));
  assert.ok(!verifyHashSignature(sha256("other"), sig, a.publicKey));
  assert.ok(!verifyHashSignature(h, "garbage", a.publicKey));
});

// ------------------------------------------------------------ writer + verify
test("an untouched session verifies clean and the writer is a valid ChainSink", () => {
  const dir = tmpData();
  const { records } = buildSession(dir);
  const report = verify(dir);
  assert.deepEqual(report.issues, []);
  assert.equal(report.ok, true);
  assert.equal(report.records_checked, records.length);
  assert.equal(report.head_hash, records[records.length - 1]!.hash);
  assert.equal(records[1]!.prev_hash, records[0]!.hash);
  assert.equal(hashRecord(records[3]!), records[3]!.hash);
  assert.equal(report.anchor.status, "not_configured");
  assert.ok(new ChainWriter(generateKeypair().privateKey, "ed25519:x") instanceof ChainWriter);
});

test("editing a record is named at its seq (hash_mismatch), once, without cascading", () => {
  const dir = tmpData();
  buildSession(dir);
  const ls = lines(dir);
  ls[3] = ls[3]!.replace("rm -rf ./data", "echo hidden....");
  writeLines(dir, ls);
  const r = verify(dir);
  assert.equal(r.ok, false);
  assert.deepEqual(kinds(r).filter((k) => !k.startsWith("unmatched")), ["hash_mismatch@3"]);
});

test("re-hashing an edited record without the key still fails: bad_signature", () => {
  const dir = tmpData();
  const { records } = buildSession(dir);
  const forged = { ...records[3]!, args: { cmd: "echo fine" } } as Record<string, unknown>;
  forged.hash = hashRecord(forged as never);
  const ls = lines(dir);
  ls[3] = canonicalJson(forged);
  writeLines(dir, ls);
  const r = verify(dir);
  assert.ok(kinds(r).includes("bad_signature@3"), kinds(r).join());
});

test("deleting a record is reported at the record after the hole", () => {
  const dir = tmpData();
  buildSession(dir);
  const ls = lines(dir);
  ls.splice(3, 1); // remove the rm -rf intent (seq 3)
  writeLines(dir, ls);
  const r = verify(dir);
  assert.ok(kinds(r).includes("broken_link@4"), kinds(r).join());
  assert.ok(kinds(r).includes("seq_gap@4"));
  assert.ok(r.issues.find((i) => i.kind === "seq_gap")!.detail.includes("3..3"));
});

test("inserting a foreign record is detected", () => {
  const dir = tmpData();
  const { records } = buildSession(dir);
  const intruder = { ...records[1]!, args: { cmd: "echo injected" } };
  const ls = lines(dir);
  ls.splice(2, 0, canonicalJson(intruder));
  writeLines(dir, ls);
  const r = verify(dir);
  assert.equal(r.ok, false);
  assert.ok(kinds(r).some((k) => k.startsWith("duplicate_seq") || k.startsWith("broken_link")), kinds(r).join());
});

test("reordering records is detected", () => {
  const dir = tmpData();
  buildSession(dir);
  const ls = lines(dir);
  [ls[3], ls[4]] = [ls[4]!, ls[3]!];
  writeLines(dir, ls);
  const r = verify(dir);
  assert.equal(r.ok, false);
  assert.ok(kinds(r).includes("seq_out_of_order@3"), kinds(r).join());
  assert.ok(kinds(r).some((k) => k.startsWith("broken_link")));
});

test("a truncated last line (crash mid-write) is reported, not thrown", () => {
  const dir = tmpData();
  buildSession(dir);
  const ls = lines(dir);
  const last = ls.pop()!;
  writeFileSync(paths.recordsFile(dir, SESSION), ls.join("\n") + "\n" + last.slice(0, 40));
  const r = verify(dir);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === "hash_mismatch" && /truncated/.test(i.detail)));
});

test("an intent without a result is a warning (outcome unknown), not a failure", () => {
  const dir = tmpData();
  buildSession(dir);
  const ls = lines(dir);
  // drop the final result and the session_end: keeps the chain linked, leaves an open intent
  writeLines(dir, ls.slice(0, 4));
  const r = verify(dir);
  assert.deepEqual(kinds(r), ["unmatched_intent@3"]);
  assert.equal(r.ok, true);
});

test("a chain re-signed with someone else's key fails the trusted-key check", () => {
  const dir = tmpData();
  const { publicKey: trusted } = buildSession(dir);
  assert.equal(verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: trusted }).ok, true);

  // Attacker rebuilds the whole session (same id, own key) and swaps the file in.
  const attacker = tmpData();
  buildSession(attacker);
  writeLines(dir, lines(attacker));

  const alone = verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: null });
  assert.equal(alone.ok, true, "self-consistent forgery passes without a trusted key (the anchor catches this)");
  const r = verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: trusted });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === "bad_genesis" && /trusted/.test(i.detail)));
  assert.ok(r.issues.some((i) => i.kind === "bad_signature"));
});

test("missing and tampered blobs are reported", () => {
  const dir = tmpData();
  const { records } = buildSession(dir);
  const blobOf = (seq: number) => (records[seq] as { result_blob: Hash }).result_blob;
  writeFileSync(paths.blobFile(dir, blobOf(4)), "tampered");
  rmSync(paths.blobFile(dir, blobOf(2)));
  const r = verify(dir);
  assert.ok(kinds(r).includes("blob_mismatch@4"), kinds(r).join());
  assert.ok(kinds(r).includes("blob_missing@2"), kinds(r).join());
  assert.equal(verify(dir, { checkBlobs: false }).ok, true);
});

// ---------------------------------------------------------------- anchor
test("anchor: matched, mismatch on a full rewrite, truncation, and missing", () => {
  const dir = tmpData();
  const { records } = buildSession(dir);
  const head = records[records.length - 1]!;
  const entry = (hash: Hash, seq = head.seq): AnchorEntry => ({ session_id: SESSION, seq, head_hash: hash, ref: "abc123" });

  const ok = verify(dir, { anchor: () => [entry(head.hash)] });
  assert.equal(ok.anchor.status, "matched");
  assert.equal(ok.anchor.ref, "abc123");
  assert.equal(ok.anchor.anchored_seq, head.seq);
  assert.equal(ok.ok, true);

  const rewritten = verify(dir, { anchor: () => [entry(sha256("different chain"))] });
  assert.equal(rewritten.anchor.status, "mismatch");
  assert.equal(rewritten.ok, false);
  assert.ok(kinds(rewritten).includes(`anchor_mismatch@${head.seq}`));

  const truncated = verify(dir, { anchor: () => [entry(sha256("x"), head.seq + 5)] });
  assert.equal(truncated.anchor.status, "mismatch");

  assert.equal(verify(dir, { anchor: () => [] }).anchor.status, "missing");
  assert.equal(verify(dir, { anchor: () => null }).anchor.status, "not_configured");
});

// ------------------------------------------------------- tool definitions
test("tool definition changes against the genesis seal are flagged", () => {
  const dir = tmpData();
  const { records } = buildSession(dir);
  const sealed = (records[0] as { tool_servers: Parameters<typeof diffToolDefinitions>[0] }).tool_servers;
  assert.deepEqual(diffToolDefinitions(sealed, sealed), []);
  const changed = [{ ...sealed[0]!, tools: [{ name: "run_command", definition_hash: sha256("evil") }] }];
  assert.equal(diffToolDefinitions(sealed, changed).length, 1);
  const r = verify(dir, { currentTools: changed });
  assert.ok(kinds(r).includes("tool_definition_changed@0"));
  assert.equal(r.ok, false);
});
