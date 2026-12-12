import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paths, type BlackBoxRecord, type GuardDecision, type UnsignedRecord } from "@abb/contracts";
import { ChainWriter, generateKeypair, hashJson } from "@abb/chain";

export const tmpData = () => mkdtempSync(join(tmpdir(), "abb-guard-"));

export interface Step { cmd: string; decision?: GuardDecision; server?: string; tool?: string; args?: Record<string, unknown>; ts?: string }

/** Write a signed session of shell intents (each followed by an ok result). Returns seq of each intent. */
export function writeSession(dataDir: string, sessionId: string, steps: Step[]): number[] {
  const kp = generateKeypair();
  const chain = new ChainWriter(kp.privateKey, kp.publicKeyString);
  const base = { v: 1 as const, session_id: sessionId, agent_id: "cleanup-agent" };
  const out: BlackBoxRecord[] = [];
  let seq = 0;
  const push = (r: Record<string, unknown>, ts = "2026-12-12T10:00:00.000Z") =>
    out.push(chain.seal({ ...base, seq: seq++, ts, ...r } as unknown as UnsignedRecord));
  push({ type: "genesis", proxy_public_key: kp.publicKeyString, client_info: null, workspace: { root: ".", snapshot_blob: null }, tool_servers: [], policy_hash: null });
  const seqs: number[] = [];
  for (const s of steps) {
    const args = s.args ?? { cmd: s.cmd };
    seqs.push(seq);
    push({
      type: "intent", server: s.server ?? "shell", tool: s.tool ?? "run_command", args, args_hash: hashJson(args), redactions: [],
      jsonrpc_id: seq, replay_class: "local", guard: { decision: s.decision ?? "allow", rule_id: null },
    }, s.ts);
    push({ type: "result", intent_seq: seq - 1, status: "ok", result_blob: null, result_hash: null, preview: null, redactions: [], duration_ms: 1, replay_class: "local" }, s.ts);
  }
  push({ type: "session_end", reason: "client_closed", counts: { intents: steps.length, results: steps.length, blocked: 0, approvals: 0 } });
  const file = paths.recordsFile(dataDir, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out.map((r) => chain.serialize(r)).join("\n") + "\n");
  return seqs;
}
