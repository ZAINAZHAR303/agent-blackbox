import { resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  newSessionId,
  type GenesisRecord,
  type IntentRecord,
  type ResultRecord,
  type ResultStatus,
  type SessionEndRecord,
} from "@abb/contracts";
import { replayClassFor, type LoadedConfig } from "./config.js";
import { UpstreamManager } from "./upstream.js";
import { SessionRecorder, hashJson, tempCanonicalJson, type ChainSink } from "./recorder.js";
import { log } from "./log.js";

export const PROXY_SERVER_INFO = { name: "agent-black-box", version: "0.1.0" };
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const PREVIEW_CHARS = 500;

export interface ProxyOptions {
  config: LoadedConfig;
  dataDir: string;
  /** Step 1: from BLACKBOX_AGENT_ID. Step 2: derived from the agent's token. */
  agentId: string;
  sessionId?: string;
  chain?: ChainSink;
}

export type ShutdownReason = SessionEndRecord["reason"];

/**
 * One proxy = one session = one chain.
 * Agent side: an MCP server exposing every upstream tool as "<server>__<tool>".
 * Tool side: an MCP client per upstream server.
 * Every tools/call: intent (fsync) -> forward -> result.
 */
export class BlackBoxProxy {
  readonly sessionId: string;
  readonly server: Server;
  readonly recorder: SessionRecorder;
  private readonly upstream: UpstreamManager;
  private genesisWritten = false;
  private shuttingDown: Promise<void> | null = null;
  private readonly counts = { intents: 0, results: 0, blocked: 0, approvals: 0 };

  constructor(private readonly opts: ProxyOptions) {
    this.sessionId = opts.sessionId ?? newSessionId();
    this.upstream = new UpstreamManager(opts.config);
    this.recorder = new SessionRecorder(opts.dataDir, this.sessionId, opts.agentId, opts.chain);
    this.server = new Server(PROXY_SERVER_INFO, { capabilities: { tools: { listChanged: false } } });

    this.server.oninitialized = () => this.ensureGenesis();
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.upstream.exposedTools() }));
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
      this.handleCall(request.params.name, request.params.arguments ?? {}, extra.requestId),
    );
  }

  /** Starts every upstream server. Call before connect(). */
  async start(): Promise<void> {
    await this.upstream.start();
  }

  /** Connects the agent side. The session ends when this transport closes. */
  async connect(transport: Transport): Promise<void> {
    this.server.onclose = () => void this.shutdown("client_closed");
    await this.server.connect(transport);
    log(`session ${this.sessionId} recording as agent "${this.opts.agentId}"`);
  }

  private ensureGenesis(): void {
    if (this.genesisWritten) return;
    this.genesisWritten = true;
    const client = this.server.getClientVersion();
    const root = this.opts.config.workspace?.root;
    this.recorder.append<GenesisRecord>({
      type: "genesis",
      proxy_public_key: "ed25519:UNSIGNED", // Step 2: real public key from chain/
      client_info: client ? { name: client.name, version: client.version } : null,
      workspace: {
        root: root ? resolve(this.opts.config.baseDir, root) : this.opts.config.baseDir,
        snapshot_blob: null, // Step 2: tar.gz snapshot of the workspace
      },
      tool_servers: this.upstream.seals(),
      policy_hash: null, // Step 3: hash of the loaded policy file
    });
  }

  private async handleCall(
    exposedName: string,
    args: Record<string, unknown>,
    jsonrpcId: string | number,
  ): Promise<CallToolResult> {
    const target = this.upstream.resolve(exposedName);
    if (!target) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${exposedName}`);
    this.ensureGenesis();

    const replayClass = replayClassFor(this.opts.config, target.server, target.tool);

    // 1. Write-ahead: the intent is on disk before anything reaches the tool.
    const intent = this.recorder.append<IntentRecord>({
      type: "intent",
      server: target.server,
      tool: target.tool,
      args,
      args_hash: hashJson(args),
      redactions: [], // Step 2
      jsonrpc_id: jsonrpcId,
      replay_class: replayClass,
      guard: { decision: "allow", rule_id: null }, // Step 3
    });
    this.counts.intents += 1;

    // 2. Forward.
    const started = performance.now();
    let status: ResultStatus;
    let payload: unknown;
    let result: CallToolResult | undefined;
    let failure: McpError | undefined;
    try {
      result = await this.upstream.call(
        target.server,
        target.tool,
        args,
        this.opts.config.call_timeout_ms ?? DEFAULT_CALL_TIMEOUT_MS,
      );
      status = result.isError ? "tool_error" : "ok";
      payload = result;
    } catch (err) {
      failure =
        err instanceof McpError ? err : new McpError(ErrorCode.InternalError, `upstream failed: ${(err as Error).message}`);
      status = failure.code === ErrorCode.RequestTimeout ? "timeout" : "protocol_error";
      payload = { error: { code: failure.code, message: failure.message, data: failure.data ?? null } };
    }
    const durationMs = Math.round(performance.now() - started);

    // 3. Result. If the session closed meanwhile, leave the intent unmatched ("outcome unknown").
    if (!this.recorder.closed) {
      const bytes = tempCanonicalJson(payload);
      const blob = this.recorder.writeBlob(bytes);
      this.recorder.append<ResultRecord>({
        type: "result",
        intent_seq: intent.seq,
        status,
        result_blob: blob,
        result_hash: hashJson(payload), // Step 2: differs from the blob once redaction exists
        preview: previewOf(payload),
        redactions: [],
        duration_ms: durationMs,
        replay_class: replayClass,
      });
      this.counts.results += 1;
    }

    if (failure) throw failure;
    return result!;
  }

  /** Idempotent. Writes session_end (if the session started), closes everything. */
  shutdown(reason: ShutdownReason): Promise<void> {
    this.shuttingDown ??= (async () => {
      if (this.genesisWritten && !this.recorder.closed) {
        this.recorder.append<SessionEndRecord>({ type: "session_end", reason, counts: { ...this.counts } });
      }
      this.recorder.close(reason === "error" ? "crashed" : "closed");
      await this.upstream.close();
      await this.server.close().catch(() => undefined);
      log(`session ${this.sessionId} closed (${reason}): ${this.counts.intents} call(s) recorded`);
    })();
    return this.shuttingDown;
  }
}

/** Text content joined, else structured content, else the error message. */
export function previewOf(payload: unknown): string | null {
  const p = payload as {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    error?: { message?: string };
  };
  let text: string | null = null;
  if (Array.isArray(p?.content)) {
    const parts = p.content.map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : `[${c.type}]`));
    text = parts.join("\n");
  }
  if (!text && p?.structuredContent !== undefined) text = JSON.stringify(p.structuredContent);
  if (!text && p?.error?.message) text = `error: ${p.error.message}`;
  if (text === null) return null;
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}
