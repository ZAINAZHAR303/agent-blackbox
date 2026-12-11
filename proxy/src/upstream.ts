import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CompatibilityCallToolResultSchema,
  type CallToolResult,
  type Implementation,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { exposedToolName, type ToolServerSeal } from "@abb/contracts";
import type { LoadedConfig } from "./config.js";
import { hashJson } from "./recorder.js";
import { log } from "./log.js";

export interface UpstreamTool {
  server: string;
  /** Upstream tool name. */
  tool: string;
  /** Name shown to the agent: "<server>__<tool>". */
  exposedName: string;
  /** Definition as the upstream server returned it. */
  definition: Tool;
}

interface Connection {
  name: string;
  client: Client;
  serverInfo: Implementation | null;
  tools: Tool[];
}

export const PROXY_CLIENT_INFO: Implementation = { name: "agent-black-box-proxy", version: "0.1.0" };

/** Starts every server in servers.json and routes calls to the right one. */
export class UpstreamManager {
  private readonly connections = new Map<string, Connection>();
  private readonly toolsByExposedName = new Map<string, UpstreamTool>();

  constructor(private readonly config: LoadedConfig) {}

  async start(): Promise<void> {
    for (const [name, server] of Object.entries(this.config.servers)) {
      const transport = new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        ...(server.env ? { env: server.env } : {}),
        cwd: resolve(this.config.baseDir, server.cwd ?? "."),
        stderr: "inherit", // upstream logs go to our stderr, never to the agent's stdout
      });
      const client = new Client(PROXY_CLIENT_INFO, { capabilities: {} });
      try {
        await client.connect(transport);
      } catch (err) {
        await this.close();
        throw new Error(`could not start upstream server "${name}": ${(err as Error).message}`);
      }
      const tools = await listAllTools(client);
      this.connections.set(name, { name, client, serverInfo: client.getServerVersion() ?? null, tools });
      for (const definition of tools) {
        const exposedName = exposedToolName(name, definition.name);
        this.toolsByExposedName.set(exposedName, { server: name, tool: definition.name, exposedName, definition });
      }
      log(`upstream "${name}" ready: ${tools.length} tool(s)`);
    }
  }

  /** Tools as the agent sees them: same definitions, prefixed names. */
  exposedTools(): Tool[] {
    return [...this.toolsByExposedName.values()].map((t) => ({ ...t.definition, name: t.exposedName }));
  }

  resolve(exposedName: string): UpstreamTool | undefined {
    return this.toolsByExposedName.get(exposedName);
  }

  /** Seals for the genesis record: server info + a hash of every tool definition. */
  seals(): ToolServerSeal[] {
    return [...this.connections.values()].map((c) => ({
      name: c.name,
      transport: "stdio" as const,
      server_info: c.serverInfo ? { name: c.serverInfo.name, version: c.serverInfo.version } : null,
      tools: c.tools.map((t) => ({ name: t.name, definition_hash: hashJson(t) })),
    }));
  }

  /**
   * Forwards one call. Uses the permissive result schema so the proxy passes results
   * through unchanged instead of validating them. Throws McpError on JSON-RPC errors
   * and timeouts, exactly like a direct connection would.
   */
  async call(server: string, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<CallToolResult> {
    const conn = this.connections.get(server);
    if (!conn) throw new Error(`unknown upstream server "${server}"`);
    const result = await conn.client.request(
      { method: "tools/call", params: { name: tool, arguments: args } },
      CompatibilityCallToolResultSchema,
      { timeout: timeoutMs },
    );
    return result as CallToolResult;
  }

  async close(): Promise<void> {
    const all = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(all.map((c) => c.client.close()));
  }
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}
