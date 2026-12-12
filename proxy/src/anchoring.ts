import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { BlackBoxRecord, Hash } from "@abb/contracts";
import { anchorConfigFromEnv, anchorEveryN, anchorHead } from "@abb/anchor";
import { log } from "./log.js";

/**
 * Automatic anchoring: publishes the chain head (a hash, never log content) to the
 * anchor repo every N records and once more when the session ends, so nobody has to
 * remember `blackbox anchor` and a full rewrite of the local chain stops matching.
 *
 * Anchoring must never break or slow down a session:
 *  - periodic anchors run after the current tool call has been answered (setImmediate),
 *  - every failure (no git, no network) is logged, never thrown,
 *  - the final anchor runs during shutdown, after the agent has disconnected.
 */

export interface AnchorHeadInput {
  sessionId: string;
  seq: number;
  hash: Hash;
}

export interface AnchorOutcome {
  ref: string;
  pushed: boolean;
  warning: string | null;
}

/** Where heads go. Production: the Git anchor repo (@abb/anchor). Tests: a fake. */
export interface Anchorer {
  readonly everyN: number;
  anchor(head: AnchorHeadInput): AnchorOutcome;
  /**
   * Optional: hand the FINAL anchor to a background process that outlives the proxy.
   * MCP clients kill the proxy ~2 s after disconnecting, and a push can take longer.
   */
  anchorInBackground?(head: AnchorHeadInput): void;
}

export interface AnchorAttempt {
  seq: number;
  kind: "periodic" | "final" | "final-background";
  ok: boolean;
  ref: string | null;
  pushed: boolean;
  message: string | null;
}

/**
 * Enabled only when ANCHOR_REPO_URL or ANCHOR_REPO_DIR is set (see .env.example).
 * ANCHOR_EVERY_N sets the period (default 50).
 */
export function anchorerFromEnv(env: NodeJS.ProcessEnv, dataDir: string): Anchorer | null {
  if (!env.ANCHOR_REPO_URL?.trim() && !env.ANCHOR_REPO_DIR?.trim()) return null;
  const cfg = anchorConfigFromEnv(env, dataDir);
  if (!cfg) return null;
  return {
    everyN: anchorEveryN(env),
    anchor: (head) => anchorHead(cfg, { sessionId: head.sessionId, seq: head.seq, hash: head.hash }),
    anchorInBackground: (head) => {
      // Same runtime flags as this process (e.g. --import tsx in development), detached so it survives us.
      const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
      const script = fileURLToPath(new URL(`./anchor-final${ext}`, import.meta.url));
      const child = spawn(process.execPath, [...process.execArgv, script, dataDir, head.sessionId], {
        detached: true,
        stdio: ["ignore", "ignore", "inherit"],
        env,
        windowsHide: true,
      });
      child.unref();
    },
  };
}

export class AutoAnchor {
  /** Last seq an anchor was SCHEDULED for: drives the every-N spacing. */
  private lastScheduledSeq: number | null = null;
  /** Last seq an anchor actually RAN for. Only this one lets final() skip. */
  private lastDoneSeq: number | null = null;
  private readonly pending = new Set<NodeJS.Immediate>();
  readonly attempts: AnchorAttempt[] = [];

  constructor(private readonly anchorer: Anchorer) {}

  /** Call after every record. Schedules an anchor when N records have passed since the last one. */
  onRecord(record: BlackBoxRecord): void {
    if (record.seq - (this.lastScheduledSeq ?? -1) < this.anchorer.everyN) return;
    this.lastScheduledSeq = record.seq;
    const handle = setImmediate(() => {
      this.pending.delete(handle);
      this.run(record, "periodic");
    });
    this.pending.add(handle);
  }

  /**
   * Call once at session end with the last record. Cancels periodic anchors that have not
   * run yet (the final head covers them) and anchors the last record unless that exact
   * record was already anchored.
   */
  final(record: BlackBoxRecord | null, opts: { background?: boolean } = {}): void {
    for (const handle of this.pending) clearImmediate(handle);
    this.pending.clear();
    if (!record || record.seq === this.lastDoneSeq) return;
    this.lastScheduledSeq = record.seq;
    if (opts.background && this.anchorer.anchorInBackground) {
      this.lastDoneSeq = record.seq;
      try {
        this.anchorer.anchorInBackground({ sessionId: record.session_id, seq: record.seq, hash: record.hash });
        this.attempts.push({ seq: record.seq, kind: "final-background", ok: true, ref: null, pushed: false, message: null });
        log(`final anchor of ${record.session_id} (seq ${record.seq}) handed to a background process`);
      } catch (err) {
        const message = (err as Error).message;
        this.attempts.push({ seq: record.seq, kind: "final-background", ok: false, ref: null, pushed: false, message });
        log(`could not start the background anchor (the session is unaffected): ${message}`);
      }
      return;
    }
    this.run(record, "final");
  }

  private run(record: BlackBoxRecord, kind: AnchorAttempt["kind"]): void {
    this.lastDoneSeq = record.seq;
    try {
      const r = this.anchorer.anchor({ sessionId: record.session_id, seq: record.seq, hash: record.hash });
      this.attempts.push({ seq: record.seq, kind, ok: true, ref: r.ref, pushed: r.pushed, message: r.warning });
      log(`anchored ${record.session_id} at seq ${record.seq} (${r.ref.slice(0, 8)}${r.pushed ? ", pushed" : ", local only"})`);
      if (r.warning) log(`anchor warning: ${r.warning}`);
    } catch (err) {
      const message = (err as Error).message;
      this.attempts.push({ seq: record.seq, kind, ok: false, ref: null, pushed: false, message });
      log(`anchor failed at seq ${record.seq} (the session is unaffected): ${message}`);
    }
  }
}
