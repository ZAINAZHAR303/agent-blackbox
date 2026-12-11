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
 *  - [ ] Step 2: per-agent tokens (BLACKBOX_TOKEN) -> agent_id
 *  - [ ] Step 2: workspace snapshot in genesis, redaction, B's signed chain via ChainSink
 *  - [ ] Step 3: guard evaluation before forwarding (deny / require_approval)
 */
export { BlackBoxProxy, previewOf, PROXY_SERVER_INFO, type ProxyOptions, type ShutdownReason } from "./proxy.js";
export { loadConfig, parseConfig, replayClassFor, type LoadedConfig, type ProxyConfig, type ServerConfig } from "./config.js";
export { SessionRecorder, TempChain, hashJson, sha256, tempCanonicalJson, type ChainSink } from "./recorder.js";
export { UpstreamManager, type UpstreamTool } from "./upstream.js";
