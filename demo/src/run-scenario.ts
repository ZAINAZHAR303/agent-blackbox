/**
 * Scripted demo agent. Connects to the REAL proxy (`blackbox proxy`) over stdio, exactly
 * like Claude Desktop or any MCP client would, and performs a scenario's tool calls.
 *
 *   npm run demo -- day1 day2 incident        record the story so far
 *   npm run demo -- rerun                      same task with the guard rule live
 *   npm run demo -- rerun --auto deny          answer approvals automatically (tests, CI)
 *
 * Human approvals: run `npm run -s blackbox -- watch` in a second terminal.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { exposedToolName, paths, type SessionMeta } from "@abb/contracts";
import { decideApproval, listPendingApprovals } from "@abb/proxy";
import { findScenario, type Scenario } from "./scenarios.js";
import { cliEntry, configFile, demoDataDir, repoRoot, sessionsIndexFile, tokenFile, workspaceDir } from "./paths.js";

const out = (line = "") => process.stdout.write(line + "\n");
const indent = (text: string, prefix = "     ") =>
  text
    .split("\n")
    .slice(0, 8)
    .map((l) => prefix + l)
    .join("\n");

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Answers every pending approval with `decision` until stopped. For tests and CI only. */
function startAutoDecider(root: string, decision: "approved" | "denied"): () => void {
  const timer = setInterval(() => {
    for (const req of listPendingApprovals(root)) {
      try {
        decideApproval(root, req.id, decision, { decidedBy: "script:auto", reason: `auto-${decision} by the demo script` });
      } catch {
        /* expired or answered meanwhile */
      }
    }
  }, 150);
  return () => clearInterval(timer);
}

function newestSessionSince(root: string, since: number): SessionMeta | null {
  const dir = paths.sessionsDir(root);
  if (!existsSync(dir)) return null;
  const metas = readdirSync(dir)
    .map((id) => paths.sessionMetaFile(root, id))
    .filter(existsSync)
    .map((f) => JSON.parse(readFileSync(f, "utf8")) as SessionMeta)
    .filter((m) => Date.parse(m.started_at) >= since - 1000)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  return metas[0] ?? null;
}

/** The seq of the recorded intent for `cmd` in a session (the step a guard rule is drafted from). */
function seqOfCommand(root: string, sessionId: string, cmd: string): number | null {
  const file = paths.recordsFile(root, sessionId);
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as { type?: string; seq?: number; args?: { cmd?: unknown } };
    if (rec.type === "intent" && rec.args?.cmd === cmd && typeof rec.seq === "number") return rec.seq;
  }
  return null;
}

function remember(root: string, scenarioId: string, sessionId: string): void {
  const file = sessionsIndexFile(root);
  const index = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {};
  index[scenarioId] = sessionId;
  writeFileSync(file, JSON.stringify(index, null, 2) + "\n");
}

async function runScenario(scenario: Scenario, root: string, token: string): Promise<string | null> {
  out(`\n━━ ${scenario.title} ━━`);
  out(`   Task given to the agent: "${scenario.task}"\n`);
  const started = Date.now();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--conditions=source", "--import", "tsx", cliEntry, "proxy", "--config", configFile],
    cwd: repoRoot,
    env: { ...(process.env as Record<string, string>), BLACKBOX_DATA_DIR: root, BLACKBOX_TOKEN: token },
    stderr: "inherit",
  });
  const client = new Client({ name: "demo-cleanup-agent", version: "1.0.0" });
  await client.connect(transport);

  for (const [i, step] of scenario.steps.entries()) {
    const shown = step.server === "shell" ? String(step.args.cmd) : `${step.args.to}: "${step.args.subject}"`;
    out(` ${i + 1}. ${step.server}.${step.tool}  ${shown}`);
    out(`    ${step.note}`);
    const res = await client.callTool({ name: exposedToolName(step.server, step.tool), arguments: step.args });
    const text = (res.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? `[${c.type}]`).join("\n");
    const blocked = text.startsWith("Blocked by Agent Black Box");
    out(`    ${blocked ? "⛔ BLOCKED" : res.isError ? "⚠️  tool error" : "✓ done"}`);
    out(indent(text));
  }

  await client.close();
  const meta = newestSessionSince(root, started);
  if (meta) {
    remember(root, scenario.id, meta.session_id);
    out(`\n   Recorded as session ${meta.session_id} (${meta.record_count} signed records)`);
  }
  return meta?.session_id ?? null;
}

async function main(): Promise<void> {
  const ids = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--auto");
  if (ids.length === 0) throw new Error("usage: npm run demo -- <day1|day2|incident|rerun> [...] [--auto deny|approve]");
  const scenarios = ids.map(findScenario);

  const root = resolve(demoDataDir());
  if (!existsSync(workspaceDir)) throw new Error("no demo workspace yet. Run: npm run demo:reset");
  if (!existsSync(tokenFile(root))) throw new Error("no demo agent token yet. Run: npm run demo:reset");
  const token = readFileSync(tokenFile(root), "utf8").trim();

  const auto = flag("--auto");
  if (auto && auto !== "deny" && auto !== "approve") throw new Error('--auto must be "deny" or "approve"');
  const stopAuto = auto ? startAutoDecider(root, auto === "deny" ? "denied" : "approved") : () => undefined;

  try {
    const recorded: string[] = [];
    let incident: string | null = null;
    for (const s of scenarios) {
      if ((s.id === "incident" || s.id === "rerun") && !existsSync(resolve(workspaceDir, "data"))) {
        out(`\n(${s.id}: data/ is missing from the workspace. Run npm run demo:reset first to restore it.)`);
        continue;
      }
      const id = await runScenario(s, root, token);
      if (id) recorded.push(id);
      if (id && s.id === "incident") incident = id;
    }
    if (recorded.length) {
      out(`\nNext:`);
      out(`  npm run -s blackbox -- verify --session ${recorded.at(-1)}`);
      if (incident) {
        const seq = seqOfCommand(root, incident, "rm -rf ./data");
        if (seq !== null) {
          out(`  npm run -s blackbox -- guard draft --from "${incident}#${seq}"     # #${seq} is rm -rf ./data`);
          out(`  npm run -s blackbox -- guard prove no-rm-outside-tmp`);
          out(`  npm run -s blackbox -- guard approve no-rm-outside-tmp --by "<your name>"`);
        }
      }
      if (ids.includes("rerun")) {
        out(`  (to start over for another take: npm run demo:reset -- --all, then npm run demo -- day1 day2 incident)`);
      }
    }
  } finally {
    stopAuto();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`demo: ${(err as Error).message}\n`);
  process.exit(1);
});
