/**
 * Report shapes produced by the verifier (Role B), replay engine (Role C) and
 * guard proof (Role B). The UI, CLI and Black Box MCP server (Role D) display them.
 */
import type { Hash, ReplayClass, Timestamp } from "./record.js";

// ---------------------------------------------------------------- verify ---

export type VerifyIssueKind =
  | "bad_genesis" // seq 0 missing, wrong type, or wrong prev_hash
  | "hash_mismatch" // record content does not match its hash (edited)
  | "bad_signature" // sig does not verify with the genesis public key
  | "broken_link" // prev_hash does not equal the previous record's hash (deleted/inserted)
  | "seq_gap" // a seq number is missing
  | "seq_out_of_order" // seq numbers not strictly increasing (reordered)
  | "duplicate_seq"
  | "unmatched_intent" // intent with no result: outcome unknown
  | "orphan_result" // result pointing at a non-existent intent
  | "anchor_mismatch" // anchored head differs from the local chain
  | "blob_missing" // referenced blob not in the blob store
  | "blob_mismatch" // blob content does not match its hash
  | "tool_definition_changed"; // a tool's definition differs from the genesis seal

export interface VerifyIssue {
  seq: number | null;
  kind: VerifyIssueKind;
  detail: string;
}

export interface VerifyReport {
  session_id: string;
  /** true only when there are no issues of any kind except "unmatched_intent" warnings. */
  ok: boolean;
  records_checked: number;
  head_hash: Hash | null;
  anchor: {
    status: "matched" | "mismatch" | "missing" | "not_configured";
    /** Anchor repo commit, when available. */
    ref: string | null;
    anchored_seq: number | null;
  };
  issues: VerifyIssue[];
  verified_at: Timestamp;
}

// ---------------------------------------------------------------- replay ---

export type ReplayStepOutcome =
  | "match" // replayed result hash equals the recorded one
  | "diverged" // differs from the recording
  | "served_from_cassette" // external tool: recorded response returned
  | "blocked" // recorded as blocked, not replayed
  | "error"; // replay could not run this step

export type DivergenceCause =
  | "non_determinism"
  | "tool_changed"
  | "tampered_result"
  | "environment"
  | "unknown";

export interface ReplayStep {
  intent_seq: number;
  server: string;
  tool: string;
  replay_class: ReplayClass;
  recorded_result_hash: Hash | null;
  replayed_result_hash: Hash | null;
  outcome: ReplayStepOutcome;
  note: string | null;
}

export interface ReplayReport {
  replay_id: string;
  session_id: string;
  runtime: "sandcovery" | "docker";
  sandbox_id: string | null;
  started_at: Timestamp;
  finished_at: Timestamp;
  /** Snapshot restored and its hash matched the genesis seal. */
  snapshot_verified: boolean;
  steps: ReplayStep[];
  first_divergence: {
    intent_seq: number;
    recorded_preview: string | null;
    replayed_preview: string | null;
    likely_cause: DivergenceCause;
  } | null;
  verdict: "reproduced" | "diverged" | "failed";
  /** Set when verdict is "failed". */
  error: string | null;
}

// ----------------------------------------------------------- guard proof ---

export interface FalseBlock {
  session_id: string;
  intent_seq: number;
  server: string;
  tool: string;
  args_preview: string;
  decision: "deny" | "require_approval";
}

export interface GuardProofReport {
  rule_id: string;
  /**
   * Hash of the exact rule that was proved (everything but its approval fields). Approval
   * is refused unless the rule still hashes to this, so a rule edited after its proof, or
   * a proof written for a different rule with the same id, can never go live.
   * Optional only so that older proof files still parse; they are treated as stale.
   */
  rule_hash?: Hash;
  generated_at: Timestamp;
  /** The incident the rule must stop. */
  incident: {
    session_id: string;
    intent_seq: number;
    blocked: boolean;
    decision: "allow" | "deny" | "require_approval";
  };
  /**
   * Past sessions: evaluated against recorded intents directly (no sandbox needed).
   * Only intents that were originally allowed and NOT the incident step count.
   */
  history: {
    sessions_checked: number;
    steps_checked: number;
    false_blocks: FalseBlock[];
  };
  /** incident.blocked && history.false_blocks.length === 0 */
  passed: boolean;
}
