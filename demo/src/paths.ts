import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "@abb/contracts";

/** Every demo path in one place. */
export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const demoDir = join(repoRoot, "demo");
export const templateDir = join(demoDir, "workspace-template");
/** Where the agent actually works (a fresh copy of the template). Gitignored. */
export const workspaceDir = join(demoDir, "workspace-run");
export const configFile = join(demoDir, "servers.json");
/** Mock email server output. Gitignored. */
export const outboxFile = join(demoDir, "outbox.jsonl");
export const cliEntry = join(repoRoot, "cli", "src", "index.ts");

export const demoDataDir = (env: NodeJS.ProcessEnv = process.env) => dataDir(env);
/** The demo agent's proxy token (inside the data dir, so it is gitignored). */
export const tokenFile = (root: string) => join(root, "demo-agent.token");
/** scenario id -> latest session id, so later steps (guard, replay) can find them. */
export const sessionsIndexFile = (root: string) => join(root, "demo-sessions.json");

export const DEMO_AGENT_ID = "cleanup-agent";
