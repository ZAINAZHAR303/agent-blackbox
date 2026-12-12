import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paths, type BlackBoxRecord, type Hash, type UnsignedRecord } from "@abb/contracts";
import { ChainWriter, generateKeypair, hashJson, sha256 } from "../src/index.ts";

export const SESSION = "s_0123456789abcdef";

export function tmpData(): string {
  return mkdtempSync(join(tmpdir(), "abb-chain-"));
}

export function writeBlob(dataDir: string, text: string): Hash {
  const hash = sha256(text);
  const file = paths.blobFile(dataDir, hash);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return hash;
}

/** Build a small signed incident session: genesis, ls, rm -rf ./data, end. Returns the records. */
export function buildSession(dataDir: string, sessionId = SESSION): { records: BlackBoxRecord[]; publicKey: string } {
  const kp = generateKeypair();
  const chain = new ChainWriter(kp.privateKey, kp.publicKeyString);
  const base = { v: 1 as const, session_id: sessionId, agent_id: "cleanup-agent" };
  let seq = 0;
  const out: BlackBoxRecord[] = [];
  const push = (r: Record<string, unknown>) => {
    out.push(chain.seal({ ...base, seq: seq++, ts: `2026-12-12T10:42:0${seq}.000Z`, ...r } as unknown as UnsignedRecord));
  };

  push({
    type: "genesis",
    proxy_public_key: kp.publicKeyString,
    client_info: null,
    workspace: { root: "./workspace", snapshot_blob: null },
    tool_servers: [
      { name: "shell", transport: "stdio", server_info: null, tools: [{ name: "run_command", definition_hash: hashJson({ name: "run_command" }) }] },
    ],
    policy_hash: null,
  });
  for (const cmd of ["ls -la ./tmp ./data", "rm -rf ./data"]) {
    const args = { cmd };
    const intentSeq = seq;
    push({
      type: "intent", server: "shell", tool: "run_command", args, args_hash: hashJson(args), redactions: [],
      jsonrpc_id: intentSeq, replay_class: "local", guard: { decision: "allow", rule_id: null },
    });
    const payload = JSON.stringify({ content: [{ type: "text", text: `ran ${cmd}` }] });
    push({
      type: "result", intent_seq: intentSeq, status: "ok", result_blob: writeBlob(dataDir, payload),
      result_hash: hashJson(JSON.parse(payload)), preview: `ran ${cmd}`, redactions: [], duration_ms: 5, replay_class: "local",
    });
  }
  push({ type: "session_end", reason: "client_closed", counts: { intents: 2, results: 2, blocked: 0, approvals: 0 } });

  const file = paths.recordsFile(dataDir, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out.map((r) => chain.serialize(r)).join("\n") + "\n");
  return { records: out, publicKey: kp.publicKeyString };
}

export function lines(dataDir: string, sessionId = SESSION): string[] {
  return readFileSync(paths.recordsFile(dataDir, sessionId), "utf8").split("\n").filter(Boolean);
}

export function writeLines(dataDir: string, ls: string[], sessionId = SESSION): void {
  writeFileSync(paths.recordsFile(dataDir, sessionId), ls.join("\n") + "\n");
}
