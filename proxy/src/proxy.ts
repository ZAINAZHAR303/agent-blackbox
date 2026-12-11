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
  type Hash,
  type IntentRecord,
  type ResultRecord,
  type ResultStatus,
  type SessionEndRecord,
} from "@abb/contracts";
import { replayClassFor, type LoadedConfig } from "./config.js";
import { UpstreamManager } from "./upstream.js";
import { SessionRecorder, TempChain, hashJson, tempCanonicalJson, type ChainSink } from "./recorder.js";
import { redact } from "./redact.js";
import { SnapshotTooLargeError, snapshotWorkspace } from "./snapshot.js";
import { log } from "./log.js";

export const PROXY_SERVER_INFO = { name: "agent-black-box", version: "0.1.0" };
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const PREVIEW_CHARS = 500;

export interface ProxyOptions {
  config: LoadedConfig;
  dataDir: string;
  /** Resolved from the agent's token by the caller (see tokens.ts). Never from the agent's own claim. */
  agentId: string;
  sessionId?: string;
  /** Role B's signed chain. Defaults to the unsigned TempChain. */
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
  private readonly chain: ChainSink;
  private snapshotBlob: Hash | null = null;
  private genesisWritten = false;
  private shuttingDown: Promise<void> | null = null;
  private readonly counts = { intents: 0, results: 0, blocked: 0, approvals: 0 };

  constructor(private readonly opts: ProxyOptions) {
    this.sessionId = opts.sessionId ?? newSessionId();
    this.upstream = new UpstreamManager(opts.config);
    this.chain = opts.chain ?? new TempChain();
    this.recorder = new SessionRecorder(opts.dataDir, this.sessionId, opts.agentId, this.chain);
    this.server = new Server(PROXY_SERVER_INFO, { capabilities: { tools: { listChanged: false } } });

    this.server.oninitialized = () => this.ensureGenesis();
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.upstream.exposedTools() }));
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
      this.handleCall(request.params.name, request.params.arguments ?? {}, extra.requestId),
    );
  }

  /** Snapshots the workspace, then starts every upstream server. Call before connect(). */
  async start(): Promise<void> {
    await this.takeSnapshot();
    await this.upstream.start();
  }

  private workspaceRoot(): string {
    const root = this.opts.config.workspace?.root;
    return root ? resolve(this.opts.config.baseDir, root) : this.opts.config.baseDir;
  }

  private async takeSnapshot(): Promise<void> {
    const ws = this.opts.config.workspace;
    if (!ws?.root || ws.snapshot_on_start === false) return;
    try {
      const bytes = await snapshotWorkspace(this.workspaceRoot(), ws.exclude ? { exclude: ws.exclude } : {});
      this.snapshotBlob = this.recorder.writeBlob(bytes);
      log(`workspace snapshot: ${(bytes.length / 1024).toFixed(1)} KB (${this.snapshotBlob.slice(0, 19)}…)`);
    } catch (err) {
      if (!(err instanceof SnapshotTooLargeError)) throw err;
      log(`warning: ${err.message}; recording without a snapshot (replay will not be able to restore it)`);
    }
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
    this.recorder.append<GenesisRecord>({
      type: "genesis",
      proxy_public_key: this.chain.publicKey,
      client_info: client ? { name: client.name, version: client.version } : null,
      workspace: {
        root: this.workspaceRoot(),
        snapshot_blob: this.snapshotBlob,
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
    //    Secrets are masked in storage only; the tool still receives the original args.
    const storedArgs = redact(args, "/args");
    const intent = this.recorder.append<IntentRecord>({
      type: "intent",
      server: target.server,
      tool: target.tool,
      args: storedArgs.value,
      args_hash: hashJson(args),
      redactions: storedArgs.redactions,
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
    //    The agent gets the original result; storage gets the redacted copy + original hash.
    if (!this.recorder.closed) {
      const stored = redact(payload, "/result");
      const blob = this.recorder.writeBlob(tempCanonicalJson(stored.value));
      this.recorder.append<ResultRecord>({
        type: "result",
        intent_seq: intent.seq,
        status,
        result_blob: blob,
        result_hash: hashJson(payload),
        preview: previewOf(stored.value),
        redactions: stored.redactions,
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
