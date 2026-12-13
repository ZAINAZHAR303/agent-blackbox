import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  paths,
  type ApprovalRecord,
  type GenesisRecord,
  type GuardDecision,
  type IntentRecord,
  type ResultRecord,
  type ResultStatus,
  type SessionEndRecord,
  type SessionMeta,
} from "@abb/contracts";
import { readRecords } from "@abb/chain";

/**
 * Human- and agent-readable view of a session, shared by the MCP server and the UI.
 * One step = one tool call: what was asked, what the guard decided, who approved,
 * what came back. Built only from the signed records on disk.
 */

export interface TimelineStep {
  /** seq of the intent record: the step's id, e.g. for "<session>#<seq>". */
  seq: number;
  ts: string;
  server: string;
  tool: string;
  /** Redacted arguments, as stored. */
  args: Record<string, unknown>;
  guard: { decision: GuardDecision; rule_id: string | null };
  approval: { decision: ApprovalRecord["decision"]; decided_by: string; reason: string | null } | null;
  /** null = no result recorded (outcome unknown). */
  result: { status: ResultStatus; preview: string | null; duration_ms: number; seq: number } | null;
  replay_class: IntentRecord["replay_class"];
  /** Heuristic flag for humans: deletes, overwrites, sends, payments. */
  destructive: boolean;
}

export interface Timeline {
  session_id: string;
  agent_id: string;
  client: { name: string; version: string } | null;
  started_at: string;
  ended_at: string | null;
  end_reason: SessionEndRecord["reason"] | null;
  workspace_root: string;
  snapshot_sealed: boolean;
  policy_sealed: boolean;
  tools: string[];
  steps: TimelineStep[];
  record_count: number;
}

const SESSION_ID_RE = /^[A-Za-z0-9_]{1,64}$/;

/** Rejects anything that is not a plain session id (no paths, no traversal). */
export function assertSessionId(id: unknown): string {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) throw new Error(`not a valid session id: ${JSON.stringify(id)}`);
  return id;
}

const DESTRUCTIVE_CMD = /(^|[;&|]\s*)(rm|rmdir|mv|dd|mkfs|shred|truncate|chmod|chown|kill|drop|delete)\b|>\s*[^&]/i;
const DESTRUCTIVE_TOOL = /(delete|remove|drop|send|pay|transfer|write|overwrite|deploy|publish)/i;

export function isDestructive(tool: string, args: Record<string, unknown>): boolean {
  const cmd = typeof args.cmd === "string" ? args.cmd : typeof args.command === "string" ? args.command : null;
  if (cmd !== null) return DESTRUCTIVE_CMD.test(cmd);
  return DESTRUCTIVE_TOOL.test(tool);
}

export function buildTimeline(dataDir: string, sessionId: string): Timeline {
  assertSessionId(sessionId);
  const records = readRecords(dataDir, sessionId);
  const genesis = records[0] as GenesisRecord | undefined;
  if (!genesis || genesis.type !== "genesis") throw new Error(`session ${sessionId} not found or has no genesis record`);

  const approvals = new Map<number, ApprovalRecord>();
  const results = new Map<number, ResultRecord>();
  let end: SessionEndRecord | null = null;
  for (const r of records) {
    if (r.type === "approval") approvals.set(r.intent_seq, r);
    else if (r.type === "result") results.set(r.intent_seq, r);
    else if (r.type === "session_end") end = r;
  }

  const steps: TimelineStep[] = records
    .filter((r): r is IntentRecord => r.type === "intent")
    .map((i) => {
      const a = approvals.get(i.seq);
      const res = results.get(i.seq);
      return {
        seq: i.seq,
        ts: i.ts,
        server: i.server,
        tool: i.tool,
        args: i.args,
        guard: i.guard,
        approval: a ? { decision: a.decision, decided_by: a.decided_by, reason: a.reason } : null,
        result: res ? { status: res.status, preview: res.preview, duration_ms: res.duration_ms, seq: res.seq } : null,
        replay_class: i.replay_class,
        destructive: isDestructive(i.tool, i.args),
      };
    });

  return {
    session_id: sessionId,
    agent_id: genesis.agent_id,
    client: genesis.client_info,
    started_at: genesis.ts,
    ended_at: end?.ts ?? null,
    end_reason: end?.reason ?? null,
    workspace_root: genesis.workspace.root,
    snapshot_sealed: genesis.workspace.snapshot_blob !== null,
    policy_sealed: genesis.policy_hash !== null,
    tools: genesis.tool_servers.flatMap((s) => s.tools.map((t) => `${s.name}.${t.name}`)),
    steps,
    record_count: records.length,
  };
}

export interface SessionSummary extends SessionMeta {
  calls: number;
  blocked: number;
}

/** Recorded sessions, newest first. */
export function listSessions(dataDir: string, opts: { agentId?: string; limit?: number } = {}): SessionSummary[] {
  const dir = paths.sessionsDir(dataDir);
  if (!existsSync(dir)) return [];
  const out: SessionSummary[] = [];
  for (const id of readdirSync(dir)) {
    const metaFile = paths.sessionMetaFile(dataDir, id);
    if (!SESSION_ID_RE.test(id) || !existsSync(metaFile)) continue;
    const meta = JSON.parse(readFileSync(metaFile, "utf8")) as SessionMeta;
    if (opts.agentId && meta.agent_id !== opts.agentId) continue;
    const records = readRecords(dataDir, id);
    out.push({
      ...meta,
      calls: records.filter((r) => r.type === "intent").length,
      blocked: records.filter((r) => r.type === "result" && r.status === "blocked").length,
    });
  }
  out.sort((a, b) => b.started_at.localeCompare(a.started_at));
  return out.slice(0, opts.limit ?? 50);
}
