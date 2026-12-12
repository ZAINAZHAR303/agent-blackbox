/**
 * @abb/proxy
 * Owner: A: Proxy lead + integrator
 *
 * MCP proxy: forwards every message, writes intent/result records, tokens, redaction,
 * genesis, guard enforcement.
 *
 * Build list:
 *  - [x] M1: start upstream servers from servers.json, expose tools as <server>__<tool>, forward tools/call
 *  - [x] M1: write intent (before forwarding, fsync) and result (after) records to records.jsonl
 *  - [x] Step 2: per-agent tokens (BLACKBOX_TOKEN) -> agent_id
 *  - [x] Step 2: workspace snapshot in genesis, secret redaction (storage only)
 *  - [x] Step 2: B's signed chain (ChainWriter) via ChainSink
 *  - [x] Step 3: guard evaluation before forwarding (deny / require_approval), file-based approvals
 *  - [x] Step 3: B's evaluator via guard's createGuardEvaluator export
 *  - [x] Step 4: anchor the chain head automatically at session end / every N records
 */
export { BlackBoxProxy, previewOf, PROXY_SERVER_INFO, type ProxyOptions, type ShutdownReason } from "./proxy.js";
export { loadConfig, parseConfig, replayClassFor, type LoadedConfig, type ProxyConfig, type ServerConfig } from "./config.js";
export { SessionRecorder, TempChain, canonicalJson, hashJson, sha256, tempCanonicalJson, type ChainSink, type RecordFields } from "./recorder.js";
export { UpstreamManager, type UpstreamTool } from "./upstream.js";
export { createToken, listAgents, resolveToken, revokeAgent, validateAgentId } from "./tokens.js";
export { redact, redactString, placeholder, type RedactionResult } from "./redact.js";
export { snapshotWorkspace, SnapshotTooLargeError, DEFAULT_EXCLUDES, MAX_SNAPSHOT_BYTES } from "./snapshot.js";
export { runStdioProxy, exitWithError, AuthError, type RunProxyOptions } from "./run.js";
export { allowAll, loadGuard } from "./guard-loader.js";
export {
  FileApprover,
  decideApproval,
  defaultDecider,
  listPendingApprovals,
  normalizeApprovalId,
  type ApprovalOutcome,
  type Approver,
} from "./approvals.js";
export {
  AutoAnchor,
  anchorerFromEnv,
  type AnchorAttempt,
  type AnchorHeadInput,
  type AnchorOutcome,
  type Anchorer,
} from "./anchoring.js";
