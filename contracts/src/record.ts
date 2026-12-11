/**
 * Record format: the contract every role builds against.
 *
 * One session = one append-only JSONL file of records (see session-layout.md).
 * Only the proxy (Role A) writes records. Everyone else reads them.
 *
 * Hashing and signing (implemented by Role B in chain/):
 *   hash = "sha256:" + hex( SHA-256( canonicalJson(record without `hash` and `sig`) ) )
 *   sig  = "ed25519:" + base64url( Ed25519.sign(proxyPrivateKey, rawDigestBytes) )
 *   canonicalJson = RFC 8785 (JSON Canonicalization Scheme): sorted keys, no whitespace.
 *   The genesis record's prev_hash is GENESIS_PREV_HASH.
 *   Every later record's prev_hash is the previous record's hash.
 */

export const RECORD_FORMAT_VERSION = 1 as const;

/** "sha256:" followed by 64 lowercase hex characters. */
export type Hash = `sha256:${string}`;
/** "ed25519:" followed by a base64url signature. */
export type Signature = `ed25519:${string}`;
/** ISO-8601 UTC timestamp with milliseconds, e.g. 2026-12-12T10:42:07.311Z */
export type Timestamp = string;

export const GENESIS_PREV_HASH: Hash =
  "sha256:0000000000000000000000000000000000000000000000000000000000000000";

export type RecordType = "genesis" | "intent" | "approval" | "result" | "session_end";

/** replay_class decides what replay does with a tool call (see replay-report.ts). */
export type ReplayClass = "local" | "external";

export type GuardDecision = "allow" | "deny" | "require_approval";

/** Fields every record carries. */
export interface RecordBase {
  /** Record format version. */
  v: typeof RECORD_FORMAT_VERSION;
  /** 0 for genesis, then +1 per record with no gaps. */
  seq: number;
  type: RecordType;
  ts: Timestamp;
  session_id: string;
  /** Comes from the agent's proxy token, never from anything the agent claims. */
  agent_id: string;
  prev_hash: Hash;
  hash: Hash;
  sig: Signature;
}

/** A secret removed from args or results before storage. Its hash stays in the chain. */
export interface Redaction {
  /** JSON pointer to the redacted value, e.g. "/args/env/API_KEY" */
  path: string;
  /** Which pattern matched, e.g. "openai_key", "bearer_token", "aws_secret" */
  kind: string;
  /** Hash of the original value, so redaction does not weaken verification. */
  value_hash: Hash;
}

/** A tool as offered by an upstream server at session start. */
export interface ToolDefinitionSeal {
  name: string;
  /** Hash of the canonical JSON of the full tool definition (name, description, inputSchema). */
  definition_hash: Hash;
}

export interface ToolServerSeal {
  /** Server name from servers.json, e.g. "shell" */
  name: string;
  transport: "stdio" | "http";
  /** serverInfo returned by the upstream server's initialize response. */
  server_info: { name: string; version: string } | null;
  tools: ToolDefinitionSeal[];
}

/** seq 0 of every session. Seals the starting conditions. */
export interface GenesisRecord extends RecordBase {
  type: "genesis";
  seq: 0;
  prev_hash: typeof GENESIS_PREV_HASH;
  /** Public key that verifies every `sig` in this session: "ed25519:" + base64url(raw 32 bytes). */
  proxy_public_key: string;
  /** clientInfo the agent sent in initialize. Informational only; identity comes from the token. */
  client_info: { name: string; version: string } | null;
  workspace: {
    /** Absolute or repo-relative root that was snapshotted. */
    root: string;
    /** Blob hash of the snapshot tar.gz, or null when snapshotting is disabled. */
    snapshot_blob: Hash | null;
  };
  tool_servers: ToolServerSeal[];
  /** Hash of the active policy file at session start, or null when no policy is loaded. */
  policy_hash: Hash | null;
}

/** Written and flushed BEFORE the call is forwarded (write-ahead). */
export interface IntentRecord extends RecordBase {
  type: "intent";
  /** Server name from servers.json. */
  server: string;
  /** Upstream tool name (without the server__ prefix the agent sees). */
  tool: string;
  /** Arguments after redaction. */
  args: Record<string, unknown>;
  /** Hash of the canonical JSON of the ORIGINAL (unredacted) args. */
  args_hash: Hash;
  redactions: Redaction[];
  /** JSON-RPC id of the tools/call request, as sent by the agent. */
  jsonrpc_id: string | number;
  replay_class: ReplayClass;
  guard: {
    decision: GuardDecision;
    /** Rule that produced the decision, or null for the default allow. */
    rule_id: string | null;
  };
}

/** Written when a require_approval intent gets a human decision. */
export interface ApprovalRecord extends RecordBase {
  type: "approval";
  intent_seq: number;
  decision: "approved" | "denied" | "timeout";
  /** Who decided, e.g. "cli:alice". */
  decided_by: string;
  reason: string | null;
}

/**
 * Written after the call returns (or is blocked).
 * An intent with no matching result means "outcome unknown" (e.g. the proxy crashed mid-call);
 * the verifier reports it, the proxy never fakes one.
 */
export type ResultStatus =
  | "ok" // tool returned normally
  | "tool_error" // tool returned isError: true
  | "protocol_error" // upstream answered with a JSON-RPC error
  | "blocked" // guard denied, or approval denied/timed out: never forwarded
  | "timeout"; // proxy gave up waiting for the upstream server

export interface ResultRecord extends RecordBase {
  type: "result";
  intent_seq: number;
  status: ResultStatus;
  /** Blob hash of the full JSON-RPC result/error payload (after redaction). null when blocked. */
  result_blob: Hash | null;
  /** Hash of the canonical JSON of the ORIGINAL payload. null when blocked. */
  result_hash: Hash | null;
  /** Small human-readable preview (first ~500 chars of text content) for the UI. */
  preview: string | null;
  redactions: Redaction[];
  duration_ms: number;
  replay_class: ReplayClass;
}

export interface SessionEndRecord extends RecordBase {
  type: "session_end";
  reason: "client_closed" | "proxy_shutdown" | "error";
  counts: {
    intents: number;
    results: number;
    blocked: number;
    approvals: number;
  };
}

export type BlackBoxRecord =
  | GenesisRecord
  | IntentRecord
  | ApprovalRecord
  | ResultRecord
  | SessionEndRecord;

/**
 * A record before the chain library fills in prev_hash, hash and sig.
 * Distributive, so UnsignedRecord (no argument) keeps each record type's own fields.
 */
export type UnsignedRecord<R extends BlackBoxRecord = BlackBoxRecord> = R extends BlackBoxRecord
  ? Omit<R, "prev_hash" | "hash" | "sig">
  : never;

/** Tool name as exposed to the agent: "<server>__<tool>". */
export const TOOL_NAME_SEPARATOR = "__";

export function exposedToolName(server: string, tool: string): string {
  return `${server}${TOOL_NAME_SEPARATOR}${tool}`;
}

export function parseExposedToolName(name: string): { server: string; tool: string } | null {
  const i = name.indexOf(TOOL_NAME_SEPARATOR);
  if (i <= 0 || i + TOOL_NAME_SEPARATOR.length >= name.length) return null;
  return { server: name.slice(0, i), tool: name.slice(i + TOOL_NAME_SEPARATOR.length) };
}

const HASH_RE = /^sha256:[0-9a-f]{64}$/;
export function isHash(value: unknown): value is Hash {
  return typeof value === "string" && HASH_RE.test(value);
}
