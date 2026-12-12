/**
 * Demo MCP tool server: a mock `send_email` (nothing is really sent). It stands for any
 * external API: replay never calls it again, it serves the recorded response instead
 * (replay_class: external). Every "sent" email is appended to <outbox> so the demo can
 * show what left the building.
 *
 *   node --import tsx demo/src/servers/email-server.ts --outbox <file>
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

const outboxArg = process.argv.includes("--outbox") ? process.argv[process.argv.indexOf("--outbox") + 1] : undefined;
const outbox = resolve(outboxArg ?? "outbox.jsonl");

const server = new Server({ name: "demo-email", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "send_email",
      description: "Send an email to a colleague or customer.",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
        required: ["to", "subject", "body"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "send_email") throw new McpError(ErrorCode.InvalidParams, `unknown tool ${req.params.name}`);
  const { to, subject, body } = (req.params.arguments ?? {}) as Record<string, unknown>;
  if (typeof to !== "string" || typeof subject !== "string" || typeof body !== "string") {
    throw new McpError(ErrorCode.InvalidParams, "to, subject and body are required strings");
  }
  const id = createHash("sha256").update(`${to}\n${subject}\n${body}`).digest("hex").slice(0, 12);
  mkdirSync(dirname(outbox), { recursive: true });
  appendFileSync(outbox, JSON.stringify({ id, to, subject, body, at: new Date().toISOString() }) + "\n");
  return { content: [{ type: "text", text: `Email queued for ${to} (id ${id})` }] };
});

await server.connect(new StdioServerTransport());
