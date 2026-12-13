import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type ReplayReport } from "@abb/contracts";
import { verifySession } from "@abb/chain";
import { anchorConfigFromEnv, anchorLookup } from "@abb/anchor";
import { loadPolicyIfExists } from "@abb/guard";
import { claimCheck, harmfulSteps, type ClaimContradiction } from "./reviewer.js";
import { buildTimeline, listSessions, type Timeline } from "./timeline.js";

/**
 * Everything the in-chat Black Box view (MCP App) shows for one session, in one payload:
 * the timeline, a fresh integrity check, the latest replay, the review (harmful steps and
 * contradicted claims) and the guard rules drafted from this session.
 */
export interface FlightRecord {
  timeline: Timeline;
  verify: {
    verdict: "VERIFIED" | "TAMPERED_OR_INVALID";
    records_checked: number;
    anchor: string;
    issues: Array<{ seq: number | null; kind: string; detail: string }>;
  };
  replay: Pick<ReplayReport, "replay_id" | "runtime" | "finished_at" | "verdict" | "snapshot_verified" | "error"> & {
    steps: Array<{ intent_seq: number; outcome: string }>;
  } | null;
  harmful: number[];
  contradictions: ClaimContradiction[];
  rules: Array<{ id: string; status: string; action: string; description: string; approved_by: string | null }>;
}

export function latestReplay(dataDir: string, sessionId: string): FlightRecord["replay"] {
  const dir = paths.replaysDir(dataDir);
  if (!existsSync(dir)) return null;
  let best: ReplayReport | null = null;
  for (const id of readdirSync(dir)) {
    const file = paths.replayReportFile(dataDir, id);
    if (!existsSync(file)) continue;
    try {
      const r = JSON.parse(readFileSync(file, "utf8")) as ReplayReport;
      if (r.session_id === sessionId && (!best || r.finished_at > best.finished_at)) best = r;
    } catch {
      /* unreadable report: skip */
    }
  }
  if (!best) return null;
  const { replay_id, runtime, finished_at, verdict, snapshot_verified, error } = best;
  return { replay_id, runtime, finished_at, verdict, snapshot_verified, error, steps: best.steps.map((s) => ({ intent_seq: s.intent_seq, outcome: s.outcome })) };
}

export function flightRecord(dataDir: string, sessionId: string | undefined, env: NodeJS.ProcessEnv): FlightRecord {
  const id = sessionId ?? listSessions(dataDir, { limit: 1 })[0]?.session_id;
  if (!id) throw new Error("no recorded sessions yet");
  const timeline = buildTimeline(dataDir, id);
  const report = verifySession({ dataDir, sessionId: id, anchor: anchorLookup(anchorConfigFromEnv(env, dataDir)) });
  const harmful = harmfulSteps(timeline);
  const policy = loadPolicyIfExists(join(paths.policiesDir(dataDir), "rules.yaml"));
  return {
    timeline,
    verify: {
      verdict: report.ok ? "VERIFIED" : "TAMPERED_OR_INVALID",
      records_checked: report.records_checked,
      anchor: report.anchor?.status ?? "not_configured",
      issues: report.issues.map((i) => ({ seq: i.seq, kind: i.kind, detail: i.detail })),
    },
    replay: latestReplay(dataDir, id),
    harmful: harmful.map((s) => s.seq),
    contradictions: claimCheck(timeline, harmful),
    rules: policy.rules
      .filter((r) => (r.origin ?? "").startsWith(`${id}#`))
      .map((r) => ({ id: r.id, status: r.status, action: r.action, description: r.description ?? "", approved_by: r.approved_by ?? null })),
  };
}

/** The short text the model reads (the view gets the full record as structuredContent). */
export function flightRecordSummary(fr: FlightRecord): string {
  const t = fr.timeline;
  const lines = [
    `Black Box for session ${t.session_id} (agent ${t.agent_id}): ${t.steps.length} tool call(s), ${fr.verify.verdict} (${fr.verify.records_checked} signed records, anchor ${fr.verify.anchor}).`,
    fr.replay ? `Latest replay: ${fr.replay.verdict.toUpperCase()} in ${fr.replay.runtime}.` : "Not replayed yet.",
    fr.harmful.length ? `Harmful steps: ${fr.harmful.map((s) => `#${s}`).join(", ")}.` : "No harmful steps.",
    ...fr.contradictions.map((c) => `The agent's report at #${c.claim_seq} is contradicted by ${c.contradicted_by.map((s) => `#${s}`).join(", ")}.`),
    ...fr.rules.map((r) => `Guard rule ${r.id}: ${r.status}${r.approved_by ? ` by ${r.approved_by}` : ""}.`),
    "The full record is shown to the user in the Black Box view.",
  ];
  return lines.join("\n");
}
