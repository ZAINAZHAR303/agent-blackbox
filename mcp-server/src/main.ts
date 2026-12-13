/**
 * Stdio entry point for the Black Box MCP server (same as `blackbox mcp`).
 * Add it to any MCP client, e.g.:
 *   { "command": "node", "args": ["--conditions=source", "--import", "tsx", "cli/src/index.ts", "mcp"],
 *     "cwd": "/path/to/agent-black-box" }
 */
import { runBlackBoxMcp } from "./run.js";

runBlackBoxMcp().catch((err: unknown) => {
  process.stderr.write(`blackbox mcp: ${(err as Error).message}\n`);
  process.exit(1);
});
