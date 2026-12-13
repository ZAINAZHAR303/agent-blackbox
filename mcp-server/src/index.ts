/**
 * @abb/mcp-server
 * Owner: D: Demo + MCP server + UI (built by A while D was unavailable)
 *
 * Black Box's own MCP server so other agents can call list_sessions, get_timeline,
 * verify_session, replay_session and propose_guard, plus a reviewer agent that uses it.
 *
 * Build list:
 *  - [x] list_sessions, get_timeline, verify_session, replay_session, propose_guard (draft only)
 *  - [x] reviewer agent (MCP client) with claim check
 */
export const PACKAGE = "@abb/mcp-server";

export { createBlackBoxServer, callBlackBoxTool, SERVER_INFO, TOOLS, type BlackBoxServerOptions } from "./server.js";
export { runBlackBoxMcp } from "./run.js";
export { buildTimeline, listSessions, isDestructive, assertSessionId, type Timeline, type TimelineStep, type SessionSummary } from "./timeline.js";
export { reviewSession, harmfulSteps, claimCheck, type Review, type ReviewOptions, type ClaimContradiction } from "./reviewer.js";
