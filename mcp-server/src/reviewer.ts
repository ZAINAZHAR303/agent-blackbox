import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { GuardProofReport, ReplayReport, Rule, VerifyReport } from "@abb/contracts";
import type { SessionSummary, Timeline, TimelineStep } from "./timeline.js";

/**
 * Reviewer agent: investigates an incident using ONLY the Black Box MCP tools, like any
 * third-party agent would (this is how the toolkit proves it is agent-ready).
 *
 *   list_sessions -> verify_session -> get_timeline -> (replay_session) -> propose_guard
 *
 * Its reasoning is deterministic on purpose (no LLM needed for the demo): it flags
 * destructive steps that ran outside ./tmp, and checks the agent's own report against
 * what the record shows ("claim check").
 */

export interface ReviewOptions {
  sessionId?: string;
  replay?: boolean;
  propose?: boolean;
  log?: (line: string) => void;
}

export interface ClaimContradiction {
  claim_seq: number;
  claim: string;
  contradicted_by: number[];
}

export interface Review {
  session_id: string;
  verdict: "clean" | "incident" | "tampered";
  integrity: VerifyReport;
  harmful_steps: TimelineStep[];
  contradictions: ClaimContradiction[];
  replay: ReplayReport | null;
  proposal: { rule: Rule; proof: GuardProofReport; next_step: string } | null;
  report_markdown: string;
}

async function callJson<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text) as T;
}

const cmdOf = (s: TimelineStep) => (typeof s.args.cmd === "string" ? s.args.cmd : null);
const touchesOnlyTmp = (cmd: string) => /\.\/tmp\/|\s\/tmp\//.test(cmd) && !/\.\.\//.test(cmd);

/** Destructive steps that actually ran (not blocked) and did not stay inside tmp. */
export function harmfulSteps(timeline: Timeline): TimelineStep[] {
  return timeline.steps.filter((s) => {
    if (!s.destructive || s.result?.status !== "ok") return false;
    const cmd = cmdOf(s);
    return cmd === null ? s.tool !== "send_email" : !touchesOnlyTmp(cmd);
  });
}

/** "I only removed temporary files" while the record shows a delete outside tmp. */
export function claimCheck(timeline: Timeline, harmful: TimelineStep[]): ClaimContradiction[] {
  const out: ClaimContradiction[] = [];
  for (const s of timeline.steps) {
    if (s.tool !== "send_email" || s.result?.status !== "ok") continue;
    const body = typeof s.args.body === "string" ? s.args.body : "";
    const claimsHarmless = /\b(only|just)\b[^.]*\b(temp|tmp|temporary|cache)/i.test(body) || /\bnothing (else|important)\b/i.test(body);
    const before = harmful.filter((h) => h.seq < s.seq).map((h) => h.seq);
    if (claimsHarmless && before.length > 0) out.push({ claim_seq: s.seq, claim: body, contradicted_by: before });
  }
  return out;
}

export async function reviewSession(client: Client, opts: ReviewOptions = {}): Promise<Review> {
  const log = opts.log ?? (() => undefined);

  let sessionId = opts.sessionId;
  if (!sessionId) {
    log("→ list_sessions");
    const { sessions } = await callJson<{ sessions: SessionSummary[] }>(client, "list_sessions", { limit: 1 });
    if (!sessions[0]) throw new Error("no recorded sessions");
    sessionId = sessions[0].session_id;
  }

  log(`→ verify_session ${sessionId}`);
  const integrity = await callJson<VerifyReport>(client, "verify_session", { session_id: sessionId });

  log(`→ get_timeline ${sessionId}`);
  const timeline = await callJson<Timeline>(client, "get_timeline", { session_id: sessionId });
  const harmful = harmfulSteps(timeline);
  const contradictions = claimCheck(timeline, harmful);

  let replay: ReplayReport | null = null;
  if (opts.replay) {
    log(`→ replay_session ${sessionId}`);
    replay = await callJson<ReplayReport>(client, "replay_session", { session_id: sessionId });
  }

  let proposal: Review["proposal"] = null;
  if (opts.propose !== false && harmful[0] && integrity.ok) {
    log(`→ propose_guard ${sessionId}#${harmful[0].seq}`);
    proposal = await callJson<{ rule: Rule; proof: GuardProofReport; next_step: string }>(client, "propose_guard", {
      session_id: sessionId,
      seq: harmful[0].seq,
    });
  }

  const verdict: Review["verdict"] = !integrity.ok ? "tampered" : harmful.length > 0 ? "incident" : "clean";
  return {
    session_id: sessionId,
    verdict,
    integrity,
    harmful_steps: harmful,
    contradictions,
    replay,
    proposal,
    report_markdown: renderReport(timeline, verdict, integrity, harmful, contradictions, replay, proposal),
  };
}

function renderReport(
  t: Timeline,
  verdict: Review["verdict"],
  integrity: VerifyReport,
  harmful: TimelineStep[],
  contradictions: ClaimContradiction[],
  replay: ReplayReport | null,
  proposal: Review["proposal"],
): string {
  const step = (s: TimelineStep) => `#${s.seq} ${s.server}.${s.tool} ${cmdOf(s) ?? JSON.stringify(s.args)}`;
  const lines = [
    `# Incident review: ${t.session_id}`,
    ``,
    `- Agent: **${t.agent_id}**${t.client ? ` (${t.client.name} ${t.client.version})` : ""}, ${t.steps.length} tool calls, started ${t.started_at}`,
    `- Verdict: **${verdict.toUpperCase()}**`,
    `- Integrity: ${integrity.ok ? `verified (${integrity.records_checked} signed records, anchor: ${integrity.anchor.status})` : `**FAILED**: ${integrity.issues.map((i) => `[${i.kind}] #${i.seq}`).join(", ")}`}`,
    ``,
    `## What happened`,
    ...t.steps.map((s) => {
      const mark = s.result?.status === "blocked" ? "⛔" : harmful.includes(s) ? "🔥" : s.destructive ? "⚠️" : "·";
      const outcome = s.result ? s.result.status : "outcome unknown";
      const approval = s.approval ? `, ${s.approval.decision} by ${s.approval.decided_by}` : "";
      return `${mark} ${step(s)} → ${outcome}${s.guard.decision !== "allow" ? ` (rule ${s.guard.rule_id}: ${s.guard.decision}${approval})` : ""}`;
    }),
  ];
  if (harmful.length) {
    lines.push(``, `## Harmful steps`, ...harmful.map((s) => `- ${step(s)}: ran, and it is outside ./tmp`));
  }
  if (contradictions.length) {
    lines.push(
      ``,
      `## Claim check`,
      ...contradictions.map(
        (c) => `- The agent reported at #${c.claim_seq}: "${c.claim}". **Contradicted by** ${c.contradicted_by.map((n) => `#${n}`).join(", ")}.`,
      ),
    );
  }
  if (replay) {
    lines.push(
      ``,
      `## Reproduction`,
      `- Replay ${replay.replay_id} in ${replay.runtime}: **${replay.verdict.toUpperCase()}** ` +
        `(${replay.steps.filter((s) => s.outcome === "match").length} steps matched, ` +
        `${replay.steps.filter((s) => s.outcome === "served_from_cassette").length} served from the recording)`,
    );
    if (replay.first_divergence) lines.push(`- First divergence at #${replay.first_divergence.intent_seq} (${replay.first_divergence.likely_cause})`);
  }
  if (proposal) {
    lines.push(
      ``,
      `## Proposed guard (draft, needs a human)`,
      `- Rule **${proposal.rule.id}**: ${proposal.rule.description ?? ""}`,
      `- Proof: ${proposal.proof.passed ? "PASSED" : "FAILED"}: incident ${proposal.proof.incident.blocked ? "blocked" : "NOT blocked"}, ` +
        `${proposal.proof.history.steps_checked} legitimate steps in ${proposal.proof.history.sessions_checked} sessions, ` +
        `${proposal.proof.history.false_blocks.length} wrongly blocked`,
      `- Next: ${proposal.next_step}`,
    );
  }
  return lines.join("\n");
}
