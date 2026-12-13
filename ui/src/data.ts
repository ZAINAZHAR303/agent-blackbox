import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type ApprovalRequest, type GuardProofReport, type ReplayReport, type Rule } from "@abb/contracts";
import { loadPolicyIfExists, readGuardProof } from "@abb/guard";
import {
  assertSessionId,
  buildTimeline,
  claimCheck,
  harmfulSteps,
  listSessions,
  type ClaimContradiction,
  type SessionSummary,
  type Timeline,
} from "@abb/mcp-server";
import { listPendingApprovals } from "@abb/proxy";

/**
 * Everything the timeline UI shows, read from the data dir. Shared by the live
 * UI server and the static export, so the hosted demo shows exactly what the
 * local UI shows.
 */

export interface SessionListItem extends SessionSummary {
  /** Destructive steps that ran outside ./tmp (same heuristic as the reviewer agent). */
  harmful: number;
}

export interface RuleView {
  rule: Rule;
  proof: GuardProofReport | null;
}

export interface SessionView {
  timeline: Timeline;
  /** seqs of harmful steps */
  harmful: number[];
  contradictions: ClaimContradiction[];
  /** Latest stored replay of this session, if any. */
  replay: ReplayReport | null;
  /** Guard rules drafted from steps of this session. */
  proposals: RuleView[];
}

export const policyFileOf = (dataDir: string) => join(paths.policiesDir(dataDir), "rules.yaml");

export function sessionList(dataDir: string, limit = 100): SessionListItem[] {
  return listSessions(dataDir, { limit }).map((s) => {
    let harmful = 0;
    try {
      harmful = harmfulSteps(buildTimeline(dataDir, s.session_id)).length;
    } catch {
      // A broken session still shows up in the list; opening it shows the error.
    }
    return { ...s, harmful };
  });
}

export function latestReplay(dataDir: string, sessionId: string): ReplayReport | null {
  const dir = paths.replaysDir(dataDir);
  if (!existsSync(dir)) return null;
  let best: ReplayReport | null = null;
  for (const id of readdirSync(dir)) {
    const file = paths.replayReportFile(dataDir, id);
    if (!existsSync(file)) continue;
    try {
      const report = JSON.parse(readFileSync(file, "utf8")) as ReplayReport;
      if (report.session_id === sessionId && (!best || report.finished_at > best.finished_at)) best = report;
    } catch {
      // ignore unreadable reports
    }
  }
  return best;
}

export function rules(dataDir: string): RuleView[] {
  return loadPolicyIfExists(policyFileOf(dataDir)).rules.map((rule) => ({ rule, proof: readGuardProof(dataDir, rule.id) }));
}

export function sessionView(dataDir: string, sessionId: string): SessionView {
  assertSessionId(sessionId);
  const timeline = buildTimeline(dataDir, sessionId);
  const harmful = harmfulSteps(timeline);
  return {
    timeline,
    harmful: harmful.map((s) => s.seq),
    contradictions: claimCheck(timeline, harmful),
    replay: latestReplay(dataDir, sessionId),
    proposals: rules(dataDir).filter((r) => r.rule.origin?.startsWith(`${sessionId}#`)),
  };
}

export function pendingApprovals(dataDir: string): ApprovalRequest[] {
  return listPendingApprovals(dataDir);
}
