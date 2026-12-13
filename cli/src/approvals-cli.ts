import { createInterface } from "node:readline/promises";
import type { ApprovalRequest } from "@abb/contracts";
import { decideApproval, listPendingApprovals } from "@abb/proxy";

const print = (text: string) => process.stdout.write(text + "\n");

export function describeRequest(r: ApprovalRequest): string {
  const secondsLeft = Math.max(0, Math.round((Date.parse(r.expires_at) - Date.now()) / 1000));
  return [
    `  id:     ${r.id}`,
    `  agent:  ${r.agent_id}`,
    `  call:   ${r.server}.${r.tool}(${JSON.stringify(r.args)})`,
    `  rule:   ${r.rule_id}${r.rule_description ? ` (${r.rule_description})` : ""}`,
    `  expires in ${secondsLeft}s`,
  ].join("\n");
}

export function listApprovals(dataDir: string): void {
  const pending = listPendingApprovals(dataDir);
  if (pending.length === 0) {
    print("No calls are waiting for approval.");
    return;
  }
  print(`${pending.length} call(s) waiting for approval:\n`);
  for (const r of pending) print(describeRequest(r) + "\n");
  print("Answer with: blackbox approve <id>  or  blackbox deny <id> [--reason \"...\"]  (add --by <your name>)");
}

const HUMAN_NAME = /^[\p{L}\p{N} ._@'-]{1,64}$/u;

/**
 * The decided_by value for a CLI decision: "cli:<name>" when --by was given, otherwise
 * "cli:<OS user name>". Throws on an empty or odd name rather than recording it.
 */
export function cliDecider(by: string | undefined): string | undefined {
  if (by === undefined) return undefined;
  const name = by.trim();
  if (!HUMAN_NAME.test(name)) {
    throw new Error(`--by needs a name (1-64 letters, digits, spaces or . _ @ ' -), got "${by}"`);
  }
  return `cli:${name}`;
}

export function answer(
  dataDir: string,
  id: string | undefined,
  decision: "approved" | "denied",
  opts: { reason?: string; by?: string } = {},
): void {
  const usage = `usage: blackbox ${decision === "approved" ? "approve" : "deny"} <id> [--reason "..."] [--by <name>]`;
  if (!id || id.startsWith("--")) throw new Error(usage);
  const decidedBy = cliDecider(opts.by);
  const req = decideApproval(dataDir, id, decision, { reason: opts.reason ?? null, decidedBy });
  const who = decidedBy ? ` as ${decidedBy.slice(4)}` : "";
  print(`${decision === "approved" ? "Approved" : "Denied"}${who}: ${req.server}.${req.tool} for agent "${req.agent_id}".`);
}

/** Interactive: prompts for every new pending call until Ctrl+C. */
export async function watchApprovals(dataDir: string, opts: { by?: string } = {}): Promise<void> {
  const decidedBy = cliDecider(opts.by);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const asked = new Set<string>();
  print("Watching for calls that need approval. Press Ctrl+C to stop.\n");
  rl.on("SIGINT", () => {
    rl.close();
    process.exit(0);
  });
  for (;;) {
    const next = listPendingApprovals(dataDir).find((r) => !asked.has(r.id));
    if (!next) {
      await new Promise((r) => setTimeout(r, 300));
      continue;
    }
    asked.add(next.id);
    print("⏸  An agent is waiting for your decision:\n" + describeRequest(next));
    const reply = (await rl.question("Allow this call? [y/N] (or type a reason to deny) ")).trim();
    const approve = /^y(es)?$/i.test(reply);
    try {
      decideApproval(dataDir, next.id, approve ? "approved" : "denied", {
        reason: approve || /^n(o)?$/i.test(reply) || reply === "" ? null : reply,
        decidedBy,
      });
      print(approve ? "✅ Approved.\n" : "⛔ Denied.\n");
    } catch (err) {
      print(`Could not record the decision: ${(err as Error).message}\n`);
    }
  }
}
