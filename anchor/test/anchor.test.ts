import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifySession, sha256 } from "@abb/chain";
import { anchorDue, anchorHead, anchorLookup, anchorSession, latestAnchor, readAnchors, type AnchorConfig } from "../src/index.ts";
import { SESSION, buildSession, lines, tmpData, writeLines } from "../../chain/test/helpers.ts";

function bareRemote(): string {
  const dir = mkdtempSync(join(tmpdir(), "abb-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir]);
  return dir;
}
const cfgFor = (repoUrl?: string): AnchorConfig => ({ repoUrl, dir: join(mkdtempSync(join(tmpdir(), "abb-anchor-")), "repo") });

test("anchoring commits only hashes, pushes to the remote and reads back", () => {
  const remote = bareRemote();
  const cfg = cfgFor(remote);
  const h = sha256("head");
  const r = anchorHead(cfg, { sessionId: SESSION, seq: 6, hash: h });
  assert.equal(r.pushed, true, r.warning ?? "");
  assert.match(r.ref, /^[0-9a-f]{40}$/);

  // a second machine sees it through the remote alone
  const other = cfgFor(remote);
  anchorHead(other, { sessionId: "s_other00000000000", seq: 1, hash: sha256("x") });
  const seen = readAnchors(other, SESSION);
  assert.deepEqual(seen.map((e) => [e.seq, e.head_hash]), [[6, h]]);
  assert.equal(latestAnchor(other, SESSION)?.seq, 6);

  const published = execFileSync("git", ["--git-dir", remote, "show", `main:anchors/${SESSION}.jsonl`], { encoding: "utf8" });
  assert.ok(!/cmd|args|rm /.test(published), "no log content in the anchor");
  assert.equal(execFileSync("git", ["--git-dir", remote, "rev-list", "--count", "main"], { encoding: "utf8" }).trim(), "2");
});

test("local-only anchor repo works without a remote", () => {
  const cfg = cfgFor();
  const r = anchorHead(cfg, { sessionId: SESSION, seq: 2, hash: sha256("a") });
  assert.equal(r.pushed, false);
  assert.equal(r.warning, null);
  anchorHead(cfg, { sessionId: SESSION, seq: 4, hash: sha256("b") });
  assert.deepEqual(readAnchors(cfg, SESSION).map((e) => e.seq), [2, 4]);
});

test("an unreachable remote does not throw: the anchor is committed locally with a warning", () => {
  const cfg = cfgFor();
  anchorHead(cfg, { sessionId: SESSION, seq: 0, hash: sha256("seed") });
  execFileSync("git", ["remote", "add", "origin", "/nonexistent/repo.git"], { cwd: cfg.dir });
  const withRemote: AnchorConfig = { ...cfg, repoUrl: "/nonexistent/repo.git" };
  const r = anchorHead(withRemote, { sessionId: SESSION, seq: 1, hash: sha256("c") });
  assert.equal(r.pushed, false);
  assert.ok(r.warning);
  assert.ok(readAnchors(withRemote, SESSION).some((e) => e.seq === 1));
});

test("end to end: verify matches the anchor, then catches a full-chain rewrite", () => {
  const dir = tmpData();
  const { publicKey } = buildSession(dir);
  const cfg = cfgFor(bareRemote());
  const res = anchorSession(cfg, dir, SESSION);
  assert.equal(res.seq, 5);

  const ok = verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: publicKey, anchor: anchorLookup(cfg) });
  assert.equal(ok.anchor.status, "matched");
  assert.equal(ok.anchor.ref, res.ref);
  assert.equal(ok.ok, true);

  // attacker rebuilds a perfectly self-consistent chain with their own key
  const attacker = tmpData();
  buildSession(attacker);
  writeLines(dir, lines(attacker));
  const r = verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: null, anchor: anchorLookup(cfg) });
  assert.equal(r.anchor.status, "mismatch");
  assert.equal(r.ok, false);

  // tail truncation: records after the anchored head are gone
  writeLines(dir, lines(attacker).slice(0, 3));
  assert.equal(verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: null, anchor: anchorLookup(cfg) }).anchor.status, "mismatch");
});

test("lookup reports not_configured without a repo and missing for an unanchored session", () => {
  const dir = tmpData();
  buildSession(dir);
  assert.equal(verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: null, anchor: anchorLookup(null) }).anchor.status, "not_configured");
  const cfg = cfgFor();
  anchorHead(cfg, { sessionId: "s_elsewhere00000000", seq: 1, hash: sha256("z") });
  assert.equal(verifySession({ dataDir: dir, sessionId: SESSION, trustedPublicKey: null, anchor: anchorLookup(cfg) }).anchor.status, "missing");
});

test("anchorDue fires every N records", () => {
  assert.equal(anchorDue(48, null, 50), false); // 49 records written so far
  assert.equal(anchorDue(49, null, 50), true); // the 50th record (seq 49)
  assert.equal(anchorDue(99, 49, 50), true);
  assert.equal(anchorDue(80, 49, 50), false);
});
