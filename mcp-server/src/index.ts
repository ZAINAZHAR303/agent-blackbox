/**
 * @abb/mcp-server
 * Owner: D: Demo + MCP server + UI
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  dataDir,
  paths,
  stepRef,
  type BlackBoxRecord,
  type SessionMeta,
} from "@abb/contracts";
import { readRecords, verifySession } from "@abb/chain";
import { draftRuleFromIntent, loadPolicyIfExists, savePolicy } from "@abb/guard";
import { providerFromEnv, replaySession, replayTtlSeconds } from "@abb/replay";

export const PACKAGE = "@abb/mcp-server";
export const SERVER_INFO = { name: "@abb/mcp-server", version: "0.1.0" };

function textResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function sessionMeta(root: string, sessionId: string): SessionMeta | null {
  const file = paths.sessionMetaFile(root, sessionId);
  if (existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as SessionMeta;
    } catch {
      return null;
    }
  }

  const records = readRecords(root, sessionId);
  if (records.length === 0) return null;
  const genesis = records[0];
  if (!genesis) return null;
  const end = records.find((r) => r.type === "session_end");
  return {
    session_id: sessionId,
    agent_id: genesis.agent_id,
    started_at: genesis.ts,
    ended_at: end?.ts ?? null,
    status: end ? "closed" : "active",
    record_count: records.length,
    head_hash: records[records.length - 1]?.hash ?? null,
  };
}

export function listSessions(root: string): SessionMeta[] {
  const sessionsDir = paths.sessionsDir(root);
  if (!existsSync(sessionsDir)) return [];
  return readdirSync(sessionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => sessionMeta(root, entry.name))
    .filter((meta): meta is SessionMeta => meta !== null)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function createRoleDServer(root: string = dataDir()): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: { listChanged: false } } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "verify_session",
        description: "Verify a recorded Agent Black Box session.",
        inputSchema: {
          type: "object",
          properties: { session_id: { type: "string" } },
          required: ["session_id"],
        },
      },
      {
        name: "get_timeline",
        description: "Get session metadata and all chain records for a timeline.",
        inputSchema: {
          type: "object",
          properties: {
            session_id: { type: "string" },
            include_records: { type: "boolean", default: true },
          },
          required: ["session_id"],
        },
      },
      {
        name: "replay_session",
        description: "Replay a session in a fresh sandbox.",
        inputSchema: {
          type: "object",
          properties: {
            session_id: { type: "string" },
            provider: { type: "string", enum: ["docker", "sandcovery"] },
          },
          required: ["session_id"],
        },
      },
      {
        name: "propose_guard",
        description: "Draft a guard rule from a recorded intent. The draft is never auto-approved.",
        inputSchema: {
          type: "object",
          properties: {
            session_id: { type: "string" },
            seq: { type: "integer", minimum: 0 },
          },
          required: ["session_id", "seq"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const sessionId = typeof args.session_id === "string" ? args.session_id : "";

    switch (request.params.name) {
      case "verify_session": {
        if (!sessionId) throw new Error("verify_session requires session_id");
        return textResult(verifySession({ dataDir: root, sessionId }));
      }
      case "get_timeline": {
        if (!sessionId) throw new Error("get_timeline requires session_id");
        const records: BlackBoxRecord[] = readRecords(root, sessionId);
        if (records.length === 0) return textResult({ error: `session ${sessionId} not found`, sessions: listSessions(root) });
        const includeRecords = args.include_records !== false;
        return textResult({
          meta: sessionMeta(root, sessionId),
          verification: verifySession({ dataDir: root, sessionId }),
          records: includeRecords ? records : undefined,
        });
      }
      case "replay_session": {
        if (!sessionId) throw new Error("replay_session requires session_id");
        const providerOverride = typeof args.provider === "string" ? args.provider : undefined;
        const report = await replaySession({
          dataDir: root,
          sessionId,
          provider: providerFromEnv(process.env, providerOverride),
          ttlSeconds: replayTtlSeconds(),
        });
        return textResult(report);
      }
      case "propose_guard": {
        if (!sessionId) throw new Error("propose_guard requires session_id");
        if (!Number.isInteger(args.seq)) throw new Error("propose_guard requires integer seq");
        const seq = Number(args.seq);
        const intent = readRecords(root, sessionId).find((r) => r.type === "intent" && r.seq === seq);
        if (!intent || intent.type !== "intent") {
          throw new Error(`${stepRef(sessionId, seq)} is not a tool-call intent`);
        }
        const policyFile = join(paths.policiesDir(root), "rules.yaml");
        const policy = loadPolicyIfExists(policyFile);
        const rule = draftRuleFromIntent(intent, policy);
        policy.rules.push(rule);
        savePolicy(policyFile, policy);
        return textResult({
          rule,
          status: "draft",
          origin: stepRef(sessionId, seq),
          enforced: false,
          next_step: `blackbox guard prove ${rule.id}`,
        });
      }
      default:
        throw new Error(`Unknown tool: ${request.params.name}`);
    }
  });

  return server;
}

export async function runRoleDServer(): Promise<void> {
  await createRoleDServer(dataDir()).connect(new StdioServerTransport());
}
