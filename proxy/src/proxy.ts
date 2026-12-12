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
  approvalId,
  newSessionId,
  type ApprovalRecord,
  type GenesisRecord,
  type GuardEvaluation,
  type GuardEvaluator,
  type Hash,
  type IntentRecord,
  type ReplayClass,
  type ResultRecord,
  type ResultStatus,
  type SessionEndRecord,
} from "@abb/contracts";
import { replayClassFor, type LoadedConfig } from "./config.js";
import { UpstreamManager } from "./upstream.js";
import { SessionRecorder, TempChain, canonicalJson, hashJson, type ChainSink } from "./recorder.js";
import { redact } from "./redact.js";
import { SnapshotTooLargeError, snapshotWorkspace } from "./snapshot.js";
import { FileApprover, type ApprovalOutcome, type Approver } from "./approvals.js";
import { allowAll } from "./guard-loader.js";
import { AutoAnchor, type AnchorAttempt, type Anchorer } from "./anchoring.js";
import { log } from "./log.js";

export const PROXY_SERVER_INFO = { name: "agent-black-box", version: "0.1.0" };
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/**
 * Many MCP clients give up on a request after 60 s, so a paused call must be decided
 * well before that or the agent sees a timeout instead of our clear "blocked" message.
 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 45_000;
const PREVIEW_CHARS = 500;

export interface ProxyOptions {
  config: LoadedConfig;
  dataDir: string;
  /** Resolved from the agent's token by the caller (see tokens.ts). Never from the agent's own claim. */
  agentId: string;
  sessionId?: string;
  /** Signed chain (ChainWriter from @abb/chain). Tests may omit it: the unsigned TempChain is used. */
  chain?: ChainSink;
  /** Role B's rule evaluator (see guard-loader.ts). Defaults to allow-all. */
  guard?: GuardEvaluator;
  /** How a human answers require_approval. Defaults to file-based approvals in dataDir. */
  approver?: Approver;
  /** Publishes the chain head every N records and at session end (see anchoring.ts). Off when omitted. */
  anchorer?: Anchorer;
  /** Run the final anchor in a detached process that survives the proxy being killed (stdio mode). */
  anchorFinalInBackground?: boolean;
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
  private readonly guard: GuardEvaluator;
  private readonly approver: Approver;
  /** Aborts pending approvals when the session ends. */
  private readonly lifetime = new AbortController();
  private readonly autoAnchor: AutoAnchor | null;
  private snapshotBlob: Hash | null = null;
  private genesisWritten = false;
  private shuttingDown: Promise<void> | null = null;
  private readonly counts = { intents: 0, results: 0, blocked: 0, approvals: 0 };

  constructor(private readonly opts: ProxyOptions) {
    this.sessionId = opts.sessionId ?? newSessionId();
    this.upstream = new UpstreamManager(opts.config);
    this.chain = opts.chain ?? new TempChain();
    this.guard = opts.guard ?? allowAll;
    this.approver = opts.approver ?? new FileApprover(opts.dataDir);
    this.autoAnchor = opts.anchorer ? new AutoAnchor(opts.anchorer) : null;
    this.recorder = new SessionRecorder(opts.dataDir, this.sessionId, opts.agentId, this.chain);
    if (this.autoAnchor) {
      const auto = this.autoAnchor;
      this.recorder.onAppend = (record) => auto.onRecord(record);
    }
    this.server = new Server(PROXY_SERVER_INFO, { capabilities: { tools: { listChanged: false } } });

    this.server.oninitialized = () => this.ensureGenesis();
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.upstream.exposedTools() }));
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
      this.handleCall(request.params.name, request.params.arguments ?? {}, extra.requestId),
    );
  }

  /** Every anchor attempt this session (empty when anchoring is off). */
  get anchorAttempts(): readonly AnchorAttempt[] {
    return this.autoAnchor?.attempts ?? [];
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
      policy_hash: this.guard.policyHash,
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

    // 1. Guard: decide before anything is recorded or forwarded. Rules see the original args.
    const evaluation = this.evaluate(target.server, target.tool, args);

    // 2. Write-ahead: the intent (with the decision) is on disk before anything reaches the tool.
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
      guard: { decision: evaluation.decision, rule_id: evaluation.rule_id },
    });
    this.counts.intents += 1;

    // 3. Enforce.
    if (evaluation.decision === "deny") {
      return this.block(intent.seq, replayClass, `rule "${evaluation.rule_id}"${this.describeRule(evaluation.rule_id)} denies this call`);
    }
    if (evaluation.decision === "require_approval") {
      const outcome = await this.askHuman(intent.seq, target.server, target.tool, storedArgs.value, evaluation.rule_id!);
      if (outcome.decision !== "approved") {
        const why =
          outcome.decision === "denied"
            ? `a human reviewer (${outcome.decided_by}) denied this call${outcome.reason ? `: ${outcome.reason}` : ""}`
            : `no human approved this call in time (${outcome.reason})`;
        return this.block(intent.seq, replayClass, `${why}. Rule "${evaluation.rule_id}"${this.describeRule(evaluation.rule_id)}`);
      }
    }

    // 4. Forward.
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

    // 5. Result. If the session closed meanwhile, leave the intent unmatched ("outcome unknown").
    //    The agent gets the original result; storage gets the redacted copy + original hash.
    if (!this.recorder.closed) {
      const stored = redact(payload, "/result");
      const blob = this.recorder.writeBlob(canonicalJson(stored.value));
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

  /** Fails closed: an evaluator error blocks the call instead of letting it through. */
  private evaluate(server: string, tool: string, args: Record<string, unknown>): GuardEvaluation {
    try {
      return this.guard.evaluate({
        server,
        tool,
        args,
        agent_id: this.opts.agentId,
        session_id: this.sessionId,
        ts: new Date().toISOString(),
      });
    } catch (err) {
      log(`guard error, blocking ${server}.${tool}: ${(err as Error).message}`);
      return { decision: "deny", rule_id: "guard-error", triggered: [] };
    }
  }

  private describeRule(ruleId: string | null): string {
    const description = this.guard.rules.find((r) => r.id === ruleId)?.description;
    return description ? ` (${description})` : "";
  }

  /** Pauses the call until a human decides, then records the decision. */
  private async askHuman(
    intentSeq: number,
    server: string,
    tool: string,
    redactedArgs: Record<string, unknown>,
    ruleId: string,
  ): Promise<ApprovalOutcome> {
    const now = Date.now();
    const timeoutMs = this.opts.config.approval_timeout_ms ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    const id = approvalId(this.sessionId, intentSeq);
    log(`approval needed for ${server}.${tool} (rule "${ruleId}"): run  blackbox watch  or  blackbox approve ${id}`);
    const outcome = await this.approver.request(
      {
        id,
        session_id: this.sessionId,
        agent_id: this.opts.agentId,
        intent_seq: intentSeq,
        server,
        tool,
        args: redactedArgs,
        rule_id: ruleId,
        rule_description: this.guard.rules.find((r) => r.id === ruleId)?.description ?? null,
        requested_at: new Date(now).toISOString(),
        expires_at: new Date(now + timeoutMs).toISOString(),
      },
      this.lifetime.signal,
    );
    if (!this.recorder.closed) {
      this.recorder.append<ApprovalRecord>({
        type: "approval",
        intent_seq: intentSeq,
        decision: outcome.decision,
        decided_by: outcome.decided_by,
        reason: outcome.reason,
      });
      this.counts.approvals += 1;
    }
    log(`approval ${id}: ${outcome.decision} by ${outcome.decided_by}`);
    return outcome;
  }

  /**
   * Records a "blocked" result (nothing was forwarded) and tells the agent why, as a
   * tool error so the model can read it and change course.
   */
  private block(intentSeq: number, replayClass: ReplayClass, why: string): CallToolResult {
    const message = `Blocked by Agent Black Box: ${why}. The call was NOT executed.`;
    if (!this.recorder.closed) {
      this.recorder.append<ResultRecord>({
        type: "result",
        intent_seq: intentSeq,
        status: "blocked",
        result_blob: null,
        result_hash: null,
        preview: message.length > PREVIEW_CHARS ? `${message.slice(0, PREVIEW_CHARS)}…` : message,
        redactions: [],
        duration_ms: 0,
        replay_class: replayClass,
      });
      this.counts.results += 1;
      this.counts.blocked += 1;
    }
    log(message);
    return { content: [{ type: "text", text: message }], isError: true };
  }

  /** Idempotent. Writes session_end (if the session started), closes everything. */
  shutdown(reason: ShutdownReason): Promise<void> {
    this.shuttingDown ??= (async () => {
      this.lifetime.abort(); // pending approvals stop waiting; their intents stay "outcome unknown"
      if (this.genesisWritten && !this.recorder.closed) {
        this.recorder.append<SessionEndRecord>({ type: "session_end", reason, counts: { ...this.counts } });
      }
      this.recorder.close(reason === "error" ? "crashed" : "closed");
      // Publish the final head (session_end) now that it is on disk. The agent has already gone.
      this.autoAnchor?.final(this.recorder.last, { background: this.opts.anchorFinalInBackground ?? false });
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
