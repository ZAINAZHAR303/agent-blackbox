#!/usr/bin/env node
/**
 * @abb/cli: the `blackbox` command.
 * Owner: A (commands from every role are wired in here).
 *
 * Done:  token, agents, revoke, proxy, approvals, approve, deny, watch (A);
 *        keys, verify, anchor, guard draft|prove|approve (B)
 *        replay (C); mcp, review (D)
 */
import { join } from "node:path";
import { dataDir, paths } from "@abb/contracts";
import { createToken, exitWithError, listAgents, revokeAgent, runStdioProxy } from "@abb/proxy";
import { readRecords, verifySession, writeKeypair } from "@abb/chain";
import { anchorConfigFromEnv, anchorLookup, anchorSession } from "@abb/anchor";
import {
  approvalBlocker, approveRule, draftRuleFromIntent, draftRuleWithLlm, formatProof, loadPolicyIfExists, proveRule,
  savePolicy, writeGuardProof,
} from "@abb/guard";
import { providerFromEnv, replaySession, replayTtlSeconds } from "@abb/replay";
import { reviewSession, runBlackBoxMcp } from "@abb/mcp-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_UI_PORT, exportSite, startUiServer } from "@abb/ui";
import { answer, listApprovals, watchApprovals } from "./approvals-cli.js";

const HELP = `blackbox: a flight recorder for AI agents

Usage:
  blackbox token <agent_id>              Create a proxy token for an agent (shown once)
  blackbox agents                        List agents that have tokens
  blackbox revoke <agent_id>             Remove every token of an agent
  blackbox proxy [--config servers.json] Run the recording proxy over stdio
                                         (the agent launches this; needs BLACKBOX_TOKEN)
  blackbox keys [--force]                Create the proxy's Ed25519 signing keypair
  blackbox verify --session <id> [--json]
                                         Check hashes, signatures, links and the anchor.
                                         Exit code 1 if anything was tampered with.
  blackbox anchor --session <id>         Commit the session's chain head to the anchor repo
  blackbox replay --session <id> [--provider docker|sandcovery] [--json]
                                         Reproduce the session in a fresh sandbox: local tools run
                                         again, external ones are served from the recording.
                                         Exit code 1 unless every replayed step matches.
  blackbox guard draft --from <session>#<seq> [--llm] [--model <id>]
                                         Draft a rule from a bad step (saved as status: draft).
                                         --llm asks an LLM for a narrower draft (needs LLM_API_KEY, see below);
                                         it is validated, proof-checked, and falls back to the built-in draft.
  blackbox guard prove <rule_id>         Incident must be blocked, past sessions must still pass
  blackbox guard approve <rule_id> --by <name>
                                         Make a proven rule live. Needs a named human.

Timeline UI:
  blackbox ui [--port 7420] [--read-only] Open the timeline UI on http://localhost:7420 (local only)
  blackbox ui --hosted [--port 7420]     Public demo behind an HTTPS proxy: read-only, listens on
                                         0.0.0.0, any Host header. Only for data you mean to publish
  blackbox ui export <dir> [--session <id>]...
                                         Freeze sessions into a static, read-only site for hosting

For other agents:
  blackbox mcp                          Serve the Black Box MCP tools over stdio (list_sessions,
                                         get_timeline, verify_session, replay_session, propose_guard)
  blackbox review [--session <id>] [--replay]
                                         Reviewer agent: investigates a session through those MCP
                                         tools and writes an incident report (latest session by default)

Human approval (for rules with action: require_approval):
  blackbox watch [--by <name>]           Prompt y/n for each paused call as it arrives
  blackbox approvals                     List calls waiting for approval
  blackbox approve <id> [--reason "..."] Let a paused call run
  blackbox deny <id> [--reason "..."]    Block a paused call
                                         --by <name> records who decided (default: your OS user name)

Environment:
  BLACKBOX_DATA_DIR   where sessions, blobs and tokens live (default ./.blackbox)
  BLACKBOX_TOKEN      the agent's token, for "blackbox proxy"
  ANCHOR_REPO_URL     public Git repo that receives chain heads (empty: local-only anchor repo)
  LLM_API_KEY         only for "guard draft --llm" (ANTHROPIC_API_KEY also works)
  LLM_BASE_URL        OpenAI-compatible endpoint, e.g. https://api.groq.com/openai/v1 (empty: Anthropic API)
  LLM_MODEL           model id; required with LLM_BASE_URL (default for Anthropic: claude-sonnet-5-5)
  ANCHOR_REPO_DIR     local clone of it (default <data dir>/anchor-repo)
  SANDBOX_PROVIDER    docker (default) or sandcovery, for "replay"
  SANDCOVERY_API_KEY  needed when SANDBOX_PROVIDER=sandcovery
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** --by <name>: undefined when absent, "" when given without a name (so it is refused, not ignored). */
function byFlag(args: string[]): string | undefined {
  return args.includes("--by") ? (flag(args, "--by") ?? "") : undefined;
}

/** Normal command output goes to stdout. Never used by `proxy`, whose stdout is MCP. */
const print = (text: string) => process.stdout.write(text + "\n");

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  const root = dataDir();

  switch (command) {
    case "token": {
      const agentId = args[0];
      if (!agentId) throw new Error("usage: blackbox token <agent_id>");
      const token = createToken(root, agentId);
      print(`Token for agent "${agentId}" (shown only once, store it safely):\n\n  ${token}\n`);
      print(`Give it to the agent's MCP config as env BLACKBOX_TOKEN.`);
      return;
    }
    case "agents": {
      const agents = listAgents(root);
      if (agents.length === 0) print("No agents yet. Create one with: blackbox token <agent_id>");
      for (const a of agents) print(`${a.agent_id}  (${a.tokens} token${a.tokens === 1 ? "" : "s"})`);
      return;
    }
    case "revoke": {
      const agentId = args[0];
      if (!agentId) throw new Error("usage: blackbox revoke <agent_id>");
      print(`Removed ${revokeAgent(root, agentId)} token(s) for "${agentId}".`);
      return;
    }
    case "approvals":
      listApprovals(root);
      return;
    case "approve":
      answer(root, args[0], "approved", { reason: flag(args, "--reason"), by: byFlag(args) });
      return;
    case "deny":
      answer(root, args[0], "denied", { reason: flag(args, "--reason"), by: byFlag(args) });
      return;
    case "watch":
      await watchApprovals(root, { by: byFlag(args) });
      return;
    case "proxy":
      await runStdioProxy({
        configPath: flag(args, "--config") ?? "servers.json",
        dataDir: root,
        token: process.env.BLACKBOX_TOKEN,
      });
      return;
    case "keys": {
      const kp = writeKeypair(root, { force: args.includes("--force") });
      print(`Created proxy keypair in ${paths.keysDir(root)}\nPublic key: ${kp.publicKeyString}`);
      print("The .key file is PRIVATE: never commit it or mount it into a sandbox.");
      return;
    }
    case "verify": {
      const sessionId = flag(args, "--session");
      if (!sessionId) throw new Error("usage: blackbox verify --session <session_id> [--json]");
      const report = verifySession({ dataDir: root, sessionId, anchor: anchorLookup(anchorConfigFromEnv(process.env, root)) });
      if (args.includes("--json")) print(JSON.stringify(report, null, 2));
      else {
        print(`Session ${sessionId}: ${report.ok ? "VERIFIED" : "TAMPERED OR INVALID"} (${report.records_checked} records, anchor: ${report.anchor.status})`);
        for (const i of report.issues) print(`  [${i.kind}] ${i.seq === null ? "-" : `#${i.seq}`}  ${i.detail}`);
      }
      if (!report.ok) process.exitCode = 1;
      return;
    }
    case "anchor": {
      const sessionId = flag(args, "--session");
      if (!sessionId) throw new Error("usage: blackbox anchor --session <session_id>");
      const cfg = anchorConfigFromEnv(process.env, root);
      if (!cfg) throw new Error("no anchor repo configured: set ANCHOR_REPO_DIR (and ANCHOR_REPO_URL to publish)");
      const r = anchorSession(cfg, root, sessionId);
      print(`Anchored ${sessionId} seq ${r.seq} (${r.head_hash}) in commit ${r.ref}${r.pushed ? " and pushed" : " (local only)"}.`);
      if (r.warning) print(`warning: ${r.warning}`);
      return;
    }
    case "mcp":
      await runBlackBoxMcp(root);
      return;
    case "ui": {
      if (args[0] === "export") {
        const outDir = args[1];
        if (!outDir || outDir.startsWith("--")) throw new Error("usage: blackbox ui export <out_dir> [--session <id>]...");
        const sessions = args.flatMap((a, i) => (args[i - 1] === "--session" ? [a] : []));
        const r = await exportSite({ dataDir: root, outDir, sessions });
        print(`Exported ${r.sessions.length} session(s) to ${r.outDir} (${r.files} files). Host it on any static host.`);
        print("It contains the recorded (redacted) arguments and results: review it before publishing.");
        return;
      }
      const portArg = flag(args, "--port") ?? process.env.UI_API_PORT;
      const port = portArg ? Number(portArg) : DEFAULT_UI_PORT;
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${portArg}`);
      const hosted = args.includes("--hosted");
      const readOnly = hosted || args.includes("--read-only");
      const { url } = await startUiServer({ dataDir: root, port, readOnly, hosted });
      print(`Agent Black Box UI: ${url}${hosted ? " (hosted: public, read-only, any Host header)" : readOnly ? " (read-only)" : ""}`);
      print(`Data dir: ${root}. Ctrl+C to stop.`);
      return;
    }
    case "review": {
      // A real MCP client talking to a real `blackbox mcp` subprocess: the reviewer only sees the tools.
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [...process.execArgv, process.argv[1]!, "mcp"],
        env: { ...(process.env as Record<string, string>), BLACKBOX_DATA_DIR: root },
        stderr: "inherit",
      });
      const client = new Client({ name: "blackbox-reviewer-agent", version: "0.1.0" });
      await client.connect(transport);
      try {
        const sessionId = flag(args, "--session");
        const review = await reviewSession(client, {
          ...(sessionId ? { sessionId } : {}),
          replay: args.includes("--replay"),
          log: (l) => print(l),
        });
        print("");
        print(review.report_markdown);
        if (review.verdict !== "clean") process.exitCode = 1;
      } finally {
        await client.close();
      }
      return;
    }
    case "replay": {
      const sessionId = flag(args, "--session");
      if (!sessionId) throw new Error("usage: blackbox replay --session <session_id> [--provider docker|sandcovery] [--json]");
      const json = args.includes("--json");
      const provider = providerFromEnv(process.env, flag(args, "--provider"));
      const icon = { match: "✅", diverged: "❌", served_from_cassette: "📼", blocked: "⛔", error: "⚠️ " } as const;
      const report = await replaySession({
        dataDir: root,
        sessionId,
        provider,
        ttlSeconds: replayTtlSeconds(),
        onStatus: (m) => !json && print(`… ${m}`),
        onStep: (s) =>
          !json && print(`  ${icon[s.outcome]} #${s.intent_seq} ${s.server}.${s.tool}  ${s.outcome}${s.note ? `  (${s.note})` : ""}`),
      });
      if (json) print(JSON.stringify(report, null, 2));
      else {
        print(`\nReplay ${report.replay_id} of ${sessionId} in ${report.runtime}: ${report.verdict.toUpperCase()}`);
        print(`  snapshot restored and hash-checked: ${report.snapshot_verified ? "yes" : "no"}`);
        if (report.error) print(`  error: ${report.error}`);
        const d = report.first_divergence;
        if (d) {
          print(`  first divergence at #${d.intent_seq} (likely cause: ${d.likely_cause})`);
          print(`    recorded: ${JSON.stringify(d.recorded_preview)}`);
          print(`    replayed: ${JSON.stringify(d.replayed_preview)}`);
        }
        if (report.workspace_after !== null) print(`  workspace after replay:\n${report.workspace_after.split("\n").map((l) => `    ${l}`).join("\n")}`);
        print(`  report: ${paths.replayReportFile(root, report.replay_id)}`);
      }
      if (report.verdict !== "reproduced") process.exitCode = 1;
      return;
    }
    case "guard": {
      const [sub, ...rest] = args;
      const policyFile = join(paths.policiesDir(root), "rules.yaml");
      if (sub === "draft") {
        const from = flag(rest, "--from");
        const m = from ? /^(.+)#(\d+)$/.exec(from) : null;
        if (!m) throw new Error("usage: blackbox guard draft --from <session_id>#<seq>");
        const [, sessionId, seqText] = m as unknown as [string, string, string];
        const intent = readRecords(root, sessionId).find((r) => r.type === "intent" && r.seq === Number(seqText));
        if (!intent || intent.type !== "intent") throw new Error(`${from} is not a tool call (intent record)`);
        const policy = loadPolicyIfExists(policyFile);
        let rule;
        if (rest.includes("--llm")) {
          const r = await draftRuleWithLlm(intent, {
            existing: policy,
            dataDir: root,
            apiKey: process.env.LLM_API_KEY ?? process.env.ANTHROPIC_API_KEY,
            baseUrl: process.env.LLM_BASE_URL || undefined,
            model: flag(rest, "--model") ?? process.env.LLM_MODEL ?? process.env.BLACKBOX_LLM_MODEL,
          });
          rule = r.rule;
          print(r.source === "llm" ? "Draft written by the LLM (validated and proof-checked)." : "LLM draft not used; built-in deterministic draft saved instead.");
          for (const n of r.notes) print(`  note: ${n}`);
        } else {
          rule = draftRuleFromIntent(intent, policy);
        }
        policy.rules.push(rule);
        savePolicy(policyFile, policy);
        print(`Drafted rule "${rule.id}" in ${policyFile} (status: draft, not enforced yet).`);
        print(`Edit it if needed, then: blackbox guard prove ${rule.id}`);
        return;
      }
      if (sub === "prove") {
        const id = rest[0];
        if (!id) throw new Error("usage: blackbox guard prove <rule_id>");
        const rule = loadPolicyIfExists(policyFile).rules.find((r) => r.id === id);
        const m = rule?.origin ? /^(.+)#(\d+)$/.exec(rule.origin) : null;
        if (!rule) throw new Error(`no rule "${id}" in ${policyFile}`);
        if (!m) throw new Error(`rule "${id}" has no origin (<session_id>#<seq>): the proof needs the incident it must stop`);
        const report = proveRule({ dataDir: root, rule, incident: { session_id: m[1] as string, seq: Number(m[2]) } });
        writeGuardProof(root, report);
        print(formatProof(report));
        if (!report.passed) process.exitCode = 1;
        return;
      }
      if (sub === "approve") {
        const id = rest[0];
        const by = flag(rest, "--by");
        if (!id || !by) throw new Error("usage: blackbox guard approve <rule_id> --by <your name>");
        if (rest.includes("--force")) throw new Error("--force was removed: a rule goes live only with a passing proof of that exact rule");
        // Check the very rule object that will be approved and saved.
        const policy = loadPolicyIfExists(policyFile);
        const rule = policy.rules.find((r) => r.id === id);
        if (!rule) throw new Error(`no rule "${id}" in ${policyFile}`);
        const blocker = approvalBlocker(root, rule);
        if (blocker) throw new Error(blocker);
        approveRule(policy, id, by);
        savePolicy(policyFile, policy);
        print(`Rule "${id}" approved by ${by}. The proxy enforces it from the next session (it reads ${policyFile}).`);
        return;
      }
      throw new Error("usage: blackbox guard draft|prove|approve ... (blackbox help)");
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      print(HELP);
      return;
    default:
      throw new Error(`unknown command "${command}". Run: blackbox help`);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  // `proxy` errors use the proxy's handler (stderr only); others print plainly.
  if (process.argv[2] === "proxy" || process.argv[2] === "mcp") exitWithError(err);
  process.stderr.write(`blackbox: ${(err as Error).message}\n`);
  process.exit(1);
});
