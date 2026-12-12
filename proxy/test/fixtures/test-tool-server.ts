/**
 * Tiny MCP tool server used only by the proxy tests.
 * Tools: echo (ok), fail (isError), slow (sleeps), crash (JSON-RPC error), big (large output).
 * Uses the low-level Server with plain JSON schemas, so no zod version coupling.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "test-tools", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "echo",
      description: "Returns the text it was given.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    { name: "fail", description: "Always returns a tool error.", inputSchema: { type: "object" } },
    {
      name: "slow",
      description: "Waits ms milliseconds, then answers.",
      inputSchema: { type: "object", properties: { ms: { type: "number" } } },
    },
    { name: "crash", description: "Answers with a JSON-RPC error.", inputSchema: { type: "object" } },
    { name: "big", description: "Returns 20 KB of text.", inputSchema: { type: "object" } },
    {
      name: "touch",
      description: "Creates a file (a real side effect, so tests can prove a call did or did not run).",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  switch (req.params.name) {
    case "echo":
      return { content: [{ type: "text", text: String(args.text ?? "") }] };
    case "fail":
      return { content: [{ type: "text", text: "something went wrong" }], isError: true };
    case "slow":
      await new Promise((r) => setTimeout(r, Number(args.ms ?? 100)));
      return { content: [{ type: "text", text: "done" }] };
    case "crash":
      throw new McpError(ErrorCode.InternalError, "tool crashed");
    case "big":
      return { content: [{ type: "text", text: "x".repeat(20_000) }] };
    case "touch": {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      const path = String(args.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "touched");
      return { content: [{ type: "text", text: `created ${path}` }] };
    }
    default:
      throw new McpError(ErrorCode.InvalidParams, `unknown tool ${req.params.name}`);
  }
});

await server.connect(new StdioServerTransport());
