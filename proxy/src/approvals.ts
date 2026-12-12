import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { userInfo } from "node:os";
import { paths, type ApprovalDecision, type ApprovalRequest } from "@abb/contracts";

/**
 * File-based human approval. The proxy cannot prompt anyone itself (its stdin/stdout
 * carry MCP), so a paused call becomes a request file; a human answers from another
 * terminal (`blackbox watch`, `blackbox approve|deny <id>`) or from the UI, which
 * writes a decision file next to it. The proxy polls for that file.
 */

export type ApprovalOutcome =
  | { decision: "approved" | "denied"; decided_by: string; reason: string | null }
  | { decision: "timeout"; decided_by: "system:timeout"; reason: string };

export interface Approver {
  request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
}

const POLL_MS = 200;

/** Writes JSON atomically (temp file + rename), so readers never see half a file. */
function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null; // missing or mid-write
  }
}

export class FileApprover implements Approver {
  constructor(private readonly dataDir: string) {}

  async request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome> {
    const requestFile = paths.approvalRequestFile(this.dataDir, req.id);
    const decisionFile = paths.approvalDecisionFile(this.dataDir, req.id);
    rmSync(decisionFile, { force: true }); // never accept a stale answer
    writeJsonAtomic(requestFile, req);
    const deadline = Date.parse(req.expires_at);
    try {
      while (Date.now() < deadline && !signal?.aborted) {
        const decision = readJson<ApprovalDecision>(decisionFile);
        if (decision && (decision.decision === "approved" || decision.decision === "denied")) {
          return { decision: decision.decision, decided_by: decision.decided_by, reason: decision.reason ?? null };
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      const why = signal?.aborted ? "session ended before a decision" : "no decision before the deadline";
      return { decision: "timeout", decided_by: "system:timeout", reason: why };
    } finally {
      rmSync(requestFile, { force: true });
      rmSync(decisionFile, { force: true });
    }
  }
}

// --------------------------------------------- helpers for the CLI and UI ---

/** Pending, unexpired requests, oldest first. */
export function listPendingApprovals(dataDir: string, now = Date.now()): ApprovalRequest[] {
  const dir = paths.approvalsDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".request.json"))
    .map((f) => readJson<ApprovalRequest>(`${dir}/${f}`))
    .filter((r): r is ApprovalRequest => r !== null && Date.parse(r.expires_at) > now)
    .filter((r) => !existsSync(paths.approvalDecisionFile(dataDir, r.id)))
    .sort((a, b) => a.requested_at.localeCompare(b.requested_at));
}

/** Accepts "<session>-<seq>" or "<session>#<seq>". */
export function normalizeApprovalId(id: string): string {
  return id.trim().replace("#", "-");
}

export function defaultDecider(prefix = "cli"): string {
  try {
    return `${prefix}:${userInfo().username}`;
  } catch {
    return `${prefix}:unknown`;
  }
}

/** Records a human decision for a pending request. Throws if there is nothing to decide. */
export function decideApproval(
  dataDir: string,
  id: string,
  decision: ApprovalDecision["decision"],
  opts: { decidedBy?: string; reason?: string | null } = {},
): ApprovalRequest {
  const normalized = normalizeApprovalId(id);
  const req = readJson<ApprovalRequest>(paths.approvalRequestFile(dataDir, normalized));
  if (!req) throw new Error(`no pending approval "${normalized}" (it may have expired or been answered)`);
  if (Date.parse(req.expires_at) <= Date.now()) throw new Error(`approval "${normalized}" has expired`);
  const answer: ApprovalDecision = {
    decision,
    decided_by: opts.decidedBy ?? defaultDecider(),
    reason: opts.reason ?? null,
    decided_at: new Date().toISOString(),
  };
  writeJsonAtomic(paths.approvalDecisionFile(dataDir, normalized), answer);
  return req;
}
