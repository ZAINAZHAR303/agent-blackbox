/**
 * Stdio entry point (same as `blackbox proxy`). The agent launches this as its MCP server:
 *
 *   node --conditions=source --import tsx proxy/src/main.ts --config servers.json
 *
 * Environment:
 *   BLACKBOX_TOKEN     the agent's proxy token (required)
 *   BLACKBOX_DATA_DIR  where sessions are written (default ./.blackbox)
 */
import { dataDir } from "@abb/contracts";
import { exitWithError, runStdioProxy } from "./run.js";

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

runStdioProxy({
  configPath: argValue("--config") ?? "servers.json",
  dataDir: dataDir(),
  token: process.env.BLACKBOX_TOKEN,
}).catch(exitWithError);
