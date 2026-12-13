import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  newReplayId,
  paths,
  type DivergenceCause,
  type GenesisRecord,
  type IntentRecord,
  type ReplayReport,
  type ReplayStep,
  type ResultRecord,
} from "@abb/contracts";
import { hashJson, readRecords, sha256 } from "@abb/chain";
import { DEFAULT_ADAPTERS, type ToolAdapter } from "./adapters.js";
import { WORKSPACE, type Sandbox, type SandboxProvider } from "./sandbox.js";

/**
 * Hybrid replay of a recorded session in a fresh sandbox:
 *  1. restore the workspace snapshot sealed in the genesis record (hash-checked),
 *  2. walk the intents in order: local tools run again for real in the sandbox;
 *     external tools are served from the recording (the cassette); blocked calls stay blocked,
 *  3. hash every replayed result and compare it with the recorded result_hash,
 *  4. report "reproduced" or the first divergence, side by side.
 * The LLM is never re-run: replay checks what the TOOLS did, not what a model might decide today.
 */

export interface ReplayOptions {
  dataDir: string;
  sessionId: string;
  provider: SandboxProvider;
  adapters?: ToolAdapter[];
  ttlSeconds?: number;
  /** Progress callback (CLI, UI, MCP server). */
  onStep?: (step: ReplayStep) => void;
  onStatus?: (message: string) => void;
}

/** ReplayReport plus what the workspace looked like after the replay (for humans). */
export interface ReplayRun extends ReplayReport {
  workspace_after: string | null;
}

const PREVIEW = 300;
const textOf = (payload: unknown): string | null => {
  const p = payload as { content?: Array<{ type: string; text?: string }> } | null;
  if (!p || !Array.isArray(p.content)) return null;
  const t = p.content.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
  return t.length > PREVIEW ? `${t.slice(0, PREVIEW)}…` : t;
};

function readBlob(dataDir: string, hash: string): Buffer | null {
  const file = paths.blobFile(dataDir, hash as `sha256:${string}`);
  return existsSync(file) ? readFileSync(file) : null;
}

/** Why did a step diverge? Best effort, from evidence on disk and the replayed output. */
function guessCause(dataDir: string, result: ResultRecord, replayedText: string | null): DivergenceCause {
  if (result.result_blob) {
    const blob = readBlob(dataDir, result.result_blob);
    if (!blob || sha256(blob) !== result.result_blob) return "tampered_result";
    if (result.redactions.length === 0 && sha256(blob) !== result.result_hash) return "tampered_result";
  }
  if (replayedText && /\[exit code 127\]|command not found|not found\n/.test(replayedText)) return "environment";
  return "non_determinism";
}

export async function replaySession(opts: ReplayOptions): Promise<ReplayRun> {
  const { dataDir, sessionId } = opts;
  const adapters = opts.adapters ?? DEFAULT_ADAPTERS;
  const status = opts.onStatus ?? (() => undefined);
  const started = new Date().toISOString();
  const replayId = newReplayId();
  const steps: ReplayStep[] = [];
  let sandbox: Sandbox | null = null;
  let snapshotVerified = false;
  let firstDivergence: ReplayReport["first_divergence"] = null;
  let workspaceAfter: string | null = null;
  let error: string | null = null;

  const finish = (verdict: ReplayReport["verdict"]): ReplayRun => {
    const report: ReplayRun = {
      replay_id: replayId,
      session_id: sessionId,
      runtime: opts.provider.name,
      sandbox_id: sandbox?.id ?? null,
      started_at: started,
      finished_at: new Date().toISOString(),
      snapshot_verified: snapshotVerified,
      steps,
      first_divergence: firstDivergence,
      verdict,
      error,
      workspace_after: workspaceAfter,
    };
    const file = paths.replayReportFile(dataDir, replayId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    return report;
  };

  const records = readRecords(dataDir, sessionId);
  const genesis = records[0] as GenesisRecord | undefined;
  if (!genesis || genesis.type !== "genesis") {
    error = `session ${sessionId} has no genesis record`;
    return finish("failed");
  }
  const snapshotHash = genesis.workspace.snapshot_blob;
  if (!snapshotHash) {
    error = "this session was recorded without a workspace snapshot, so it cannot be replayed";
    return finish("failed");
  }
  const snapshot = readBlob(dataDir, snapshotHash);
  if (!snapshot || sha256(snapshot) !== snapshotHash) {
    error = "the workspace snapshot is missing or does not match the hash sealed in the genesis record";
    return finish("failed");
  }

  try {
    status(`starting a fresh ${opts.provider.name} sandbox`);
    sandbox = await opts.provider.create({ ttlSeconds: opts.ttlSeconds ?? 1800 });
    if (sandbox.isolation === "namespace") {
      status("no network: this provider cannot block egress, so every command runs in an empty network namespace");
    }

    status("restoring the workspace snapshot from the genesis record");
    await sandbox.uploadFile(snapshot, "/tmp/snapshot.tar.gz");
    const unpack = await sandbox.exec(["sh", "-c", `mkdir -p ${WORKSPACE} && tar -xzf /tmp/snapshot.tar.gz -C ${WORKSPACE}`], { cwd: "/" });
    if (unpack.exitCode !== 0) throw new Error(`could not unpack the snapshot: ${unpack.stderr.trim()}`);
    const check = await sandbox.exec(["sha256sum", "/tmp/snapshot.tar.gz"], { cwd: "/" });
    snapshotVerified = check.exitCode === 0 && `sha256:${check.stdout.trim().split(/\s+/)[0]}` === snapshotHash;
    if (!snapshotVerified) throw new Error("the snapshot inside the sandbox does not match its sealed hash");

    const results = new Map<number, ResultRecord>();
    for (const r of records) if (r.type === "result") results.set(r.intent_seq, r);

    for (const r of records) {
      if (r.type !== "intent") continue;
      const intent = r as IntentRecord;
      const result = results.get(intent.seq);
      const step: ReplayStep = {
        intent_seq: intent.seq,
        server: intent.server,
        tool: intent.tool,
        replay_class: intent.replay_class,
        recorded_result_hash: result?.result_hash ?? null,
        replayed_result_hash: null,
        outcome: "error",
        note: null,
      };

      if (!result) {
        step.note = "no result was recorded (outcome unknown), so there is nothing to compare";
      } else if (result.status === "blocked") {
        step.outcome = "blocked";
        step.note = "blocked when recorded, so it is not run";
      } else if (intent.replay_class === "external") {
        step.outcome = "served_from_cassette";
        step.replayed_result_hash = result.result_hash;
        step.note = "external tool: the recorded response is served, the real API is not called";
      } else if (intent.redactions.length > 0) {
        step.note = "the arguments contained secrets that were redacted when recorded, so the call cannot be re-run";
      } else {
        const adapter = adapters.find((a) => a.matches(intent.server, intent.tool, intent.args));
        if (!adapter) {
          step.note = `no replay adapter for ${intent.server}.${intent.tool}`;
        } else {
          status(`re-running #${intent.seq} ${intent.server}.${intent.tool}`);
          const payload = await adapter.replay(sandbox, intent.args);
          step.replayed_result_hash = hashJson(payload);
          step.outcome = step.replayed_result_hash === result.result_hash ? "match" : "diverged";
          if (step.outcome === "diverged") {
            const replayedText = textOf(payload);
            step.note = "the replayed result differs from the recording";
            firstDivergence ??= {
              intent_seq: intent.seq,
              recorded_preview: result.preview,
              replayed_preview: replayedText,
              likely_cause: guessCause(dataDir, result, replayedText),
            };
          }
        }
      }
      steps.push(step);
      opts.onStep?.(step);
    }

    const after = await sandbox.exec(["sh", "-c", "find . -mindepth 1 -maxdepth 2 | sort"]);
    workspaceAfter = after.exitCode === 0 ? after.stdout.trim() : null;
  } catch (err) {
    error = (err as Error).message;
  } finally {
    await sandbox?.destroy().catch(() => undefined);
  }

  if (error) return finish("failed");
  return finish(firstDivergence ? "diverged" : "reproduced");
}
