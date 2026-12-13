/**
 * @abb/ui
 * Owner: D: Demo + MCP server + UI (built by A while D was unavailable)
 *
 * Timeline UI: session list, step timeline, integrity badge, replay, guard proposals,
 * and human approvals. A small Node API (`blackbox ui`) serves one static page; no
 * frontend build step. `blackbox ui export <dir>` freezes it into a static site.
 */
export const PACKAGE = "@abb/ui";

export { createUiHandler, startUiServer, DEFAULT_UI_PORT, PUBLIC_DIR, type UiServerOptions } from "./server.js";
export { exportSite, type ExportOptions, type ExportResult } from "./export.js";
export {
  sessionList,
  sessionView,
  latestReplay,
  rules,
  pendingApprovals,
  type SessionListItem,
  type SessionView,
  type RuleView,
} from "./data.js";
