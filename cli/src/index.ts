#!/usr/bin/env node
/**
 * @abb/cli: the `blackbox` command.
 * Owner: A (commands from every role are wired in here).
 *
 * Done:  token, agents, revoke, proxy, approvals, approve, deny, watch
 * To do: keys (B), verify (B), replay (C), guard draft|prove|approve (B)
 */
import { dataDir } from "@abb/contracts";
import { createToken, exitWithError, listAgents, revokeAgent, runStdioProxy } from "@abb/proxy";
import { answer, listApprovals, watchApprovals } from "./approvals-cli.js";

const HELP = `blackbox: a flight recorder for AI agents

Usage:
  blackbox token <agent_id>              Create a proxy token for an agent (shown once)
  blackbox agents                        List agents that have tokens
  blackbox revoke <agent_id>             Remove every token of an agent
  blackbox proxy [--config servers.json] Run the recording proxy over stdio
                                         (the agent launches this; needs BLACKBOX_TOKEN)

Human approval (for rules with action: require_approval):
  blackbox watch                         Prompt y/n for each paused call as it arrives
  blackbox approvals                     List calls waiting for approval
  blackbox approve <id> [--reason "..."] Let a paused call run
  blackbox deny <id> [--reason "..."]    Block a paused call

Environment:
  BLACKBOX_DATA_DIR   where sessions, blobs and tokens live (default ./.blackbox)
  BLACKBOX_TOKEN      the agent's token, for "blackbox proxy"
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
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
      answer(root, args[0], "approved", flag(args, "--reason"));
      return;
    case "deny":
      answer(root, args[0], "denied", flag(args, "--reason"));
      return;
    case "watch":
      await watchApprovals(root);
      return;
    case "proxy":
      await runStdioProxy({
        configPath: flag(args, "--config") ?? "servers.json",
        dataDir: root,
        token: process.env.BLACKBOX_TOKEN,
      });
      return;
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
  if (process.argv[2] === "proxy") exitWithError(err);
  process.stderr.write(`blackbox: ${(err as Error).message}\n`);
  process.exit(1);
});
