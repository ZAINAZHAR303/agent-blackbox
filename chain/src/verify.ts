import { existsSync, readFileSync } from "node:fs";
import type { KeyObject } from "node:crypto";
import {
  GENESIS_PREV_HASH,
  isHash,
  paths,
  type BlackBoxRecord,
  type GenesisRecord,
  type Hash,
  type ToolServerSeal,
  type VerifyIssue,
  type VerifyReport,
} from "@abb/contracts";
import { hashRecord, sha256 } from "./hash.js";
import { decodePublicKey, readTrustedPublicKey, verifyHashSignature } from "./keys.js";
import { readRawLines } from "./reader.js";

/** One anchored chain head, as published by @abb/anchor. */
export interface AnchorEntry {
  session_id: string;
  seq: number;
  head_hash: Hash;
  /** Anchor repo commit that holds it, when known. */
  ref: string | null;
}

/**
 * Looks up what was anchored for a session. Returns null when no anchor is configured,
 * [] when one is configured but holds nothing for this session.
 * Synchronous on purpose: @abb/anchor reads a local git clone.
 */
export type AnchorLookup = (sessionId: string) => AnchorEntry[] | null;

export interface VerifyOptions {
  dataDir: string;
  sessionId: string;
  anchor?: AnchorLookup;
  /**
   * Public key to trust instead of whatever the genesis record claims.
   * Default: <dataDir>/keys/proxy.ed25519.pub when it exists. Without a trusted key the
   * chain is only checked against itself, so an attacker who re-signs everything with
   * their own key would pass; the anchor check is what catches that.
   */
  trustedPublicKey?: string | null;
  /** Current tool definitions (from the live upstream servers) to compare with the genesis seal. */
  currentTools?: ToolServerSeal[];
  /** Check that referenced blobs exist and match their hash. Default true. */
  checkBlobs?: boolean;
}

/** Compare current tool definitions against the sealed ones. */
export function diffToolDefinitions(sealed: ToolServerSeal[], current: ToolServerSeal[]): string[] {
  const out: string[] = [];
  for (const s of sealed) {
    const c = current.find((x) => x.name === s.name);
    if (!c) {
      out.push(`server "${s.name}" was sealed at session start but is no longer present`);
      continue;
    }
    for (const t of s.tools) {
      const now = c.tools.find((x) => x.name === t.name);
      if (!now) out.push(`${s.name}.${t.name} was removed since session start`);
      else if (now.definition_hash !== t.definition_hash) {
        out.push(`${s.name}.${t.name} definition changed (${t.definition_hash.slice(0, 19)}… -> ${now.definition_hash.slice(0, 19)}…)`);
      }
    }
    for (const t of c.tools) {
      if (!s.tools.some((x) => x.name === t.name)) out.push(`${s.name}.${t.name} was added after session start`);
    }
  }
  for (const c of current) {
    if (!sealed.some((x) => x.name === c.name)) out.push(`server "${c.name}" was not part of the sealed session`);
  }
  return out;
}

function checkBlob(dataDir: string, blob: Hash, label: string, seq: number, issues: VerifyIssue[]): void {
  const file = paths.blobFile(dataDir, blob);
  if (!existsSync(file)) {
    issues.push({ seq, kind: "blob_missing", detail: `${label} ${blob} is not in the blob store` });
    return;
  }
  const actual = sha256(readFileSync(file));
  if (actual !== blob) {
    issues.push({ seq, kind: "blob_mismatch", detail: `${label} ${blob} has content hashing to ${actual}` });
  }
}

/**
 * Verify one session's chain. Names the exact entry that was edited, deleted,
 * inserted or reordered:
 *
 *  - edited   -> hash_mismatch at that seq (the record no longer matches its hash)
 *  - re-hashed but not re-signed -> bad_signature at that seq
 *  - deleted  -> broken_link + seq_gap at the first record AFTER the hole
 *  - inserted -> duplicate_seq / broken_link / bad_signature at the foreign record
 *  - reordered-> seq_out_of_order + broken_link at the displaced record
 *
 * Each record's prev_hash is compared with the previous record's STORED hash, so an
 * edit is reported once at the edited record and does not cascade down the chain.
 */
export function verifySession(opts: VerifyOptions): VerifyReport {
  const { dataDir, sessionId } = opts;
  const issues: VerifyIssue[] = [];
  const add = (seq: number | null, kind: VerifyIssue["kind"], detail: string) => issues.push({ seq, kind, detail });

  const lines = readRawLines(paths.recordsFile(dataDir, sessionId));
  const records: BlackBoxRecord[] = [];

  if (lines.length === 0) {
    add(null, "bad_genesis", `no records found for session ${sessionId}`);
  }

  // ---- genesis and trusted key
  let publicKey: KeyObject | null = null;
  const first = lines[0]?.record;
  if (lines.length > 0) {
    if (!first || first.type !== "genesis" || first.seq !== 0) {
      add(0, "bad_genesis", "the first record is missing or is not a genesis record with seq 0");
    } else {
      if (first.prev_hash !== GENESIS_PREV_HASH) add(0, "bad_genesis", "genesis prev_hash is not the genesis constant");
      const claimed = (first as GenesisRecord).proxy_public_key;
      try {
        publicKey = decodePublicKey(claimed);
      } catch (e) {
        add(0, "bad_genesis", `genesis proxy_public_key is unusable: ${(e as Error).message}`);
      }
      const trusted = opts.trustedPublicKey === undefined ? readTrustedPublicKey(dataDir) : opts.trustedPublicKey;
      if (trusted && trusted !== claimed) {
        add(0, "bad_genesis", "genesis public key differs from the trusted proxy key: the chain was signed by someone else");
        try {
          publicKey = decodePublicKey(trusted); // verify everything against the REAL key so forged sigs fail too
        } catch {
          /* keep the claimed key; the issue above is already recorded */
        }
      }
    }
  }

  // ---- walk the chain
  let prev: BlackBoxRecord | null = null;
  let maxSeq = -1;
  const seen = new Set<number>();
  for (const line of lines) {
    const r = line.record;
    if (!r) {
      add(line.index, "hash_mismatch", `line ${line.index + 1}: ${line.error ?? "unreadable"}`);
      continue;
    }
    records.push(r);
    const seq = r.seq;

    if (r.session_id !== sessionId) {
      add(seq, "broken_link", `record belongs to session ${String(r.session_id)}, not ${sessionId}`);
    }
    if (line.index > 0 && r.type === "genesis") {
      add(seq, "bad_genesis", "a second genesis record appears after seq 0");
    }

    // seq bookkeeping
    if (!Number.isInteger(seq)) {
      add(null, "seq_gap", `line ${line.index + 1}: seq is not an integer`);
    } else if (seen.has(seq)) {
      add(seq, "duplicate_seq", `seq ${seq} appears more than once`);
    } else if (seq < maxSeq) {
      add(seq, "seq_out_of_order", `seq ${seq} appears after seq ${maxSeq}`);
    } else if (prev && seq !== prev.seq + 1) {
      add(seq, "seq_gap", `seq jumps from ${prev.seq} to ${seq}: record(s) ${prev.seq + 1}..${seq - 1} are missing`);
    } else if (!prev && seq !== 0) {
      add(seq, "seq_gap", `first record has seq ${seq}, expected 0`);
    }
    seen.add(seq);
    if (seq > maxSeq) maxSeq = seq;

    // content hash
    let recomputed: Hash | null = null;
    try {
      recomputed = hashRecord(r);
    } catch (e) {
      add(seq, "hash_mismatch", `record cannot be canonicalised: ${(e as Error).message}`);
    }
    if (recomputed && recomputed !== r.hash) {
      add(seq, "hash_mismatch", "record content does not match its hash: it was edited after signing");
    }

    // signature over the STORED hash: edits that also fix the hash still fail here
    if (publicKey) {
      if (!isHash(r.hash) || !verifyHashSignature(r.hash, r.sig, publicKey)) {
        add(seq, "bad_signature", "signature does not verify with the proxy public key");
      }
    }

    // link to the previous record's stored hash
    if (prev) {
      if (r.prev_hash !== prev.hash) {
        add(seq, "broken_link", `prev_hash does not match the hash of the record before it (seq ${prev.seq}): a record was deleted, inserted or moved`);
      }
    }
    prev = r;
  }

  // ---- intent / result / approval pairing
  const intents = new Map<number, BlackBoxRecord>();
  const resultFor = new Set<number>();
  for (const r of records) {
    if (r.type === "intent") intents.set(r.seq, r);
    else if (r.type === "result" || r.type === "approval") {
      if (!intents.has(r.intent_seq)) {
        add(r.seq, "orphan_result", `${r.type} points at intent seq ${r.intent_seq}, which does not exist before it`);
      } else if (r.type === "result") {
        resultFor.add(r.intent_seq);
      }
    }
  }
  for (const [seq] of intents) {
    if (!resultFor.has(seq)) {
      add(seq, "unmatched_intent", "no result was recorded for this call: outcome unknown (crash mid-call, or still running)");
    }
  }

  // ---- blobs
  if (opts.checkBlobs !== false) {
    for (const r of records) {
      if (r.type === "result" && r.result_blob) checkBlob(dataDir, r.result_blob, "result blob", r.seq, issues);
      if (r.type === "genesis" && r.workspace?.snapshot_blob) {
        checkBlob(dataDir, r.workspace.snapshot_blob, "workspace snapshot", r.seq, issues);
      }
    }
  }

  // ---- tool definitions
  const genesis = records.find((r): r is GenesisRecord => r.type === "genesis");
  if (opts.currentTools && genesis) {
    for (const d of diffToolDefinitions(genesis.tool_servers, opts.currentTools)) {
      add(0, "tool_definition_changed", d);
    }
  }

  // ---- anchor
  const head = records.length > 0 ? (records[records.length - 1] as BlackBoxRecord).hash : null;
  const anchor: VerifyReport["anchor"] = { status: "not_configured", ref: null, anchored_seq: null };
  if (opts.anchor) {
    const entries = opts.anchor(sessionId);
    if (entries === null) {
      anchor.status = "not_configured";
    } else if (entries.length === 0) {
      anchor.status = "missing";
    } else {
      const bySeq = new Map(records.map((r) => [r.seq, r]));
      let allMatch = true;
      for (const e of entries) {
        const local = bySeq.get(e.seq);
        if (!local) {
          allMatch = false;
          add(e.seq, "anchor_mismatch", `anchored head at seq ${e.seq} is not in the local chain (chain truncated or rewritten)`);
        } else if (local.hash !== e.head_hash) {
          allMatch = false;
          add(e.seq, "anchor_mismatch", `local record at seq ${e.seq} has hash ${local.hash} but the anchor holds ${e.head_hash}`);
        }
      }
      const latest = entries.reduce((a, b) => (b.seq > a.seq ? b : a));
      anchor.status = allMatch ? "matched" : "mismatch";
      anchor.ref = latest.ref;
      anchor.anchored_seq = latest.seq;
    }
  }

  const blocking = issues.filter((i) => i.kind !== "unmatched_intent");
  return {
    session_id: sessionId,
    ok: blocking.length === 0,
    records_checked: lines.length,
    head_hash: head,
    anchor,
    issues,
    verified_at: new Date().toISOString(),
  };
}
