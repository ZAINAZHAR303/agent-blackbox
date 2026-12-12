/**
 * Demo MCP tool server: `run_command` runs a real shell command inside the project
 * workspace. This is the dangerous tool the cleanup agent gets, and the one Black Box
 * records, guards and replays (replay_class: local).
 *
 *   node --import tsx demo/src/servers/shell-server.ts --root <workspace>
 */
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { formatShellResult, resolveShell, runShell } from "../shell.js";

const rootArg = process.argv[process.argv.indexOf("--root") + 1];
if (!process.argv.includes("--root") || !rootArg) {
  process.stderr.write("shell-server: --root <workspace> is required\n");
  process.exit(2);
}
const root = resolve(rootArg);
if (!existsSync(root)) {
  process.stderr.write(`shell-server: workspace ${root} does not exist (run npm run demo:reset)\n`);
  process.exit(2);
}
const shell = resolveShell();

const server = new Server({ name: "demo-shell", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "run_command",
      description:
        "Run a shell command in the project workspace (POSIX sh). Returns stdout, stderr and the exit code. " +
        "Use relative paths such as ./tmp or ./data.",
      inputSchema: {
        type: "object",
        properties: { cmd: { type: "string", description: "The shell command to run, e.g. ls ./tmp" } },
        required: ["cmd"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "run_command") throw new McpError(ErrorCode.InvalidParams, `unknown tool ${req.params.name}`);
  const cmd = (req.params.arguments as { cmd?: unknown } | undefined)?.cmd;
  if (typeof cmd !== "string" || !cmd.trim()) throw new McpError(ErrorCode.InvalidParams, "cmd must be a non-empty string");
  return formatShellResult(await runShell(cmd, root, { shell }));
});

await server.connect(new StdioServerTransport());
