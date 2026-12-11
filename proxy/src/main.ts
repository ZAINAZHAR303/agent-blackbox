/**
 * Stdio entry point. The agent launches this as its MCP server:
 *
 *   node --conditions=source --import tsx proxy/src/main.ts --config servers.json
 *
 * Environment:
 *   BLACKBOX_DATA_DIR  where sessions are written (default ./.blackbox)
 *   BLACKBOX_AGENT_ID  Step 1 only: agent name. Step 2 replaces it with BLACKBOX_TOKEN.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dataDir } from "@abb/contracts";
import { loadConfig } from "./config.js";
import { BlackBoxProxy } from "./proxy.js";
import { log } from "./log.js";

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const configPath = argValue("--config") ?? "servers.json";
  const config = loadConfig(configPath);
  const agentId = process.env.BLACKBOX_AGENT_ID?.trim() || "anonymous";
  if (agentId === "anonymous") log("warning: no BLACKBOX_AGENT_ID set; recording as \"anonymous\" (tokens arrive in Step 2)");

  const proxy = new BlackBoxProxy({ config, dataDir: dataDir(), agentId });
  await proxy.start();

  const stop = (reason: "proxy_shutdown" | "client_closed") => {
    void proxy.shutdown(reason).finally(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("proxy_shutdown"));
  process.on("SIGTERM", () => stop("proxy_shutdown"));
  process.stdin.on("end", () => stop("client_closed"));

  await proxy.connect(new StdioServerTransport());
}

main().catch((err) => {
  log(`fatal: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
