import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { paths, type FalseBlock, type GuardProofReport, type Hash, type IntentRecord, type PolicyFile, type Rule } from "@abb/contracts";
import { hashJson, readRecords } from "@abb/chain";
import { Evaluator, type GuardCall } from "./evaluate.js";

export interface ProveOptions {
  dataDir: string;
  rule: Rule;
  /** The bad step the rule must stop. */
  incident: { session_id: string; seq: number };
  /** Sessions to check as history. Default: every session in the data dir. */
  sessionIds?: string[];
}

export function listSessionIds(dataDir: string): string[] {
  const dir = paths.sessionsDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(paths.recordsFile(dataDir, d.name)))
    .map((d) => d.name)
    .sort();
}

export function intentToCall(intent: IntentRecord): GuardCall {
  const at = Date.parse(intent.ts);
  return { server: intent.server, tool: intent.tool, args: intent.args, at: Number.isFinite(at) ? at : undefined };
}

const preview = (args: Record<string, unknown>): string => {
  const s = JSON.stringify(args);
  return s.length > 200 ? s.slice(0, 197) + "..." : s;
};

/**
 * Guard proof. Evaluates the candidate rule against recorded intents directly, with no sandbox:
 *
 *  1. Incident: the bad step must be blocked (deny or require_approval).
 *  2. History: every intent in every recorded session that was originally allowed, other than
 *     the incident step itself, must still be allowed. Any that would now be blocked is listed
 *     in `false_blocks` so the human can tighten the rule.
 *
 * Each session is replayed through a fresh Evaluator in recorded order, so rate-limit rules see
 * the same call history they would have seen live. The rule is evaluated even if it is still a
 * draft (that is the point: prove it BEFORE it is approved).
 */
export function proveRule(opts: ProveOptions): GuardProofReport {
  const { dataDir, rule, incident } = opts;
  const candidate: PolicyFile = { version: 1, rules: [{ ...rule, status: "draft" }] };
  const sessionIds = [...new Set([incident.session_id, ...(opts.sessionIds ?? listSessionIds(dataDir))])];

  let incidentDecision: GuardProofReport["incident"]["decision"] | null = null;
  const falseBlocks: FalseBlock[] = [];
  let stepsChecked = 0;
  let sessionsChecked = 0;

  for (const sessionId of sessionIds) {
    const records = readRecords(dataDir, sessionId);
    if (records.length === 0) {
      if (sessionId === incident.session_id) throw new Error(`incident session ${sessionId} has no records`);
      continue;
    }
    sessionsChecked += 1;
    const evaluator = new Evaluator(candidate, { rules: "all" });
    for (const r of records) {
      if (r.type !== "intent") continue;
      const verdict = evaluator.evaluate(intentToCall(r));
      const isIncident = sessionId === incident.session_id && r.seq === incident.seq;
      if (isIncident) {
        incidentDecision = verdict.decision;
        continue;
      }
      if (r.guard.decision !== "allow") continue; // only steps that were fine count as history
      stepsChecked += 1;
      if (verdict.decision !== "allow") {
        falseBlocks.push({
          session_id: sessionId,
          intent_seq: r.seq,
          server: r.server,
          tool: r.tool,
          args_preview: preview(r.args),
          decision: verdict.decision,
        });
      }
    }
  }

  if (incidentDecision === null) {
    throw new Error(`no intent at ${incident.session_id}#${incident.seq}: pick a step that is a tool call`);
  }
  const blocked = incidentDecision !== "allow";
  return {
    rule_id: rule.id,
    rule_hash: ruleContentHash(rule),
    generated_at: new Date().toISOString(),
    incident: { session_id: incident.session_id, intent_seq: incident.seq, blocked, decision: incidentDecision },
    history: { sessions_checked: sessionsChecked, steps_checked: stepsChecked, false_blocks: falseBlocks },
    passed: blocked && falseBlocks.length === 0,
  };
}

export function writeGuardProof(dataDir: string, report: GuardProofReport): string {
  const file = paths.guardProofFile(dataDir, report.rule_id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  return file;
}

export function readGuardProof(dataDir: string, ruleId: string): GuardProofReport | null {
  const file = paths.guardProofFile(dataDir, ruleId);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as GuardProofReport) : null;
}

/** Human-readable proof summary for the CLI and MCP tools. */
export function formatProof(report: GuardProofReport): string {
  const i = report.incident;
  const lines = [
    `Guard proof for ${report.rule_id}: ${report.passed ? "PASSED" : "FAILED"}`,
    `  Incident ${i.session_id}#${i.intent_seq}: ${i.blocked ? `blocked (${i.decision})` : "NOT blocked"}`,
    `  History: ${report.history.steps_checked} legit step(s) in ${report.history.sessions_checked} session(s), ${report.history.false_blocks.length} wrongly blocked`,
  ];
  for (const b of report.history.false_blocks) {
    lines.push(`    - ${b.session_id}#${b.intent_seq} ${b.server}.${b.tool} ${b.args_preview} -> ${b.decision}`);
  }
  if (!report.passed) lines.push("  Tighten the rule (match / allow_if) and prove it again before approving.");
  return lines.join("\n");
}

/**
 * Hash of what a rule enforces: every field except the approval fields (status,
 * approved_by, approved_at), which approving changes. RFC 8785 canonical JSON, SHA-256.
 */
export function ruleContentHash(rule: Rule): Hash {
  const { status: _status, approved_by: _by, approved_at: _at, ...content } = rule;
  return hashJson(content);
}

/**
 * Gate for every approval (CLI and UI): `rule` is the rule exactly as it will go live.
 * It may only go live with a passing proof of THAT rule on file: the proof must name its
 * content hash, so a rule edited after its proof (or a proof of a different rule with the
 * same id) is refused. Returns null when OK, or the reason it is refused. No override.
 */
export function approvalBlocker(dataDir: string, rule: Rule): string | null {
  const ruleId = rule.id;
  const proof = readGuardProof(dataDir, ruleId);
  if (!proof) return `no guard proof for "${ruleId}". Run: blackbox guard prove ${ruleId}`;
  if (!proof.rule_hash) return `the guard proof for "${ruleId}" predates rule hashing, so it cannot vouch for this exact rule. Run: blackbox guard prove ${ruleId}`;
  if (proof.rule_hash !== ruleContentHash(rule)) {
    return `rule "${ruleId}" changed after it was proved (the proof covers a different version). Run: blackbox guard prove ${ruleId}`;
  }
  if (!proof.passed) return `the guard proof for "${ruleId}" did not pass (${proof.history.false_blocks.length} false block(s), incident ${proof.incident.blocked ? "blocked" : "NOT blocked"})`;
  return null;
}
