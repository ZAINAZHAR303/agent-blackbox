/**
 * On-disk layout helpers. The full description is in contracts/session-layout.md.
 * Use these helpers instead of building paths by hand, so all roles agree.
 */
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Hash } from "./record.js";

export const DEFAULT_DATA_DIR = "./.blackbox";

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.BLACKBOX_DATA_DIR?.trim() || DEFAULT_DATA_DIR;
}

export const paths = {
  sessionsDir: (root: string) => join(root, "sessions"),
  sessionDir: (root: string, sessionId: string) => join(root, "sessions", sessionId),
  /** Append-only, one canonical JSON record per line. Only the proxy writes it. */
  recordsFile: (root: string, sessionId: string) => join(root, "sessions", sessionId, "records.jsonl"),
  /** Non-authoritative index for fast listing. Can always be rebuilt from records.jsonl. */
  sessionMetaFile: (root: string, sessionId: string) => join(root, "sessions", sessionId, "meta.json"),
  blobsDir: (root: string) => join(root, "blobs", "sha256"),
  /** blobs/sha256/<first 2 hex>/<remaining 62 hex> */
  blobFile: (root: string, hash: Hash) => {
    const hex = hash.slice("sha256:".length);
    return join(root, "blobs", "sha256", hex.slice(0, 2), hex.slice(2));
  },
  keysDir: (root: string) => join(root, "keys"),
  /** PRIVATE. Readable only by the proxy. Never commit, never mount into a sandbox. */
  privateKeyFile: (root: string) => join(root, "keys", "proxy.ed25519.key"),
  publicKeyFile: (root: string) => join(root, "keys", "proxy.ed25519.pub"),
  /** sha256(token) -> agent_id. Raw tokens are never stored. */
  tokensFile: (root: string) => join(root, "tokens.json"),
  policiesDir: (root: string) => join(root, "policies"),
  replaysDir: (root: string) => join(root, "replays"),
  replayReportFile: (root: string, replayId: string) => join(root, "replays", replayId, "report.json"),
  guardProofFile: (root: string, ruleId: string) => join(root, "policies", "proofs", `${ruleId}.json`),
  /** Pending human approvals. Keep BLACKBOX_DATA_DIR outside the agent's workspace so it cannot approve itself. */
  approvalsDir: (root: string) => join(root, "approvals"),
  approvalRequestFile: (root: string, id: string) => join(root, "approvals", `${id}.request.json`),
  approvalDecisionFile: (root: string, id: string) => join(root, "approvals", `${id}.decision.json`),
};

/** Approval id: "<session_id>-<intent_seq>". */
export function approvalId(sessionId: string, intentSeq: number): string {
  return `${sessionId}-${intentSeq}`;
}

/** Session metadata cached in meta.json. */
export interface SessionMeta {
  session_id: string;
  agent_id: string;
  started_at: string;
  ended_at: string | null;
  status: "active" | "closed" | "crashed";
  record_count: number;
  head_hash: Hash | null;
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

/** "s_" + 16 hex characters. */
export function newSessionId(): string {
  return `s_${randomHex(8)}`;
}

/** "r_" + 16 hex characters. */
export function newReplayId(): string {
  return `r_${randomHex(8)}`;
}

/** "bbt_" + 48 hex characters. Shown to the user once; only its hash is stored. */
export function newAgentToken(): string {
  return `bbt_${randomHex(24)}`;
}

/** Rule origin reference: "<session_id>#<seq>". */
export function stepRef(sessionId: string, seq: number): string {
  return `${sessionId}#${seq}`;
}
