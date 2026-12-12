/**
 * @abb/demo
 * Owner: D: Demo + MCP server + UI (built by A while D was unavailable)
 *
 * Demo cleanup agent, demo MCP tool servers (shell, email mock) and the demo workspace.
 *
 *   npm run demo:reset                       fresh workspace + demo agent token
 *   npm run demo -- day1 day2 incident       record the story through the real proxy
 *   npm run demo -- rerun                    same task with the guard rule live
 *
 * Build list:
 *  - [x] demo workspace template (data/, tmp/, logs/)
 *  - [x] shell (local) and email (external, mock) MCP servers
 *  - [x] scripted agent + scenarios (also the on-camera fallback)
 *  - [ ] live LLM cleanup agent (optional)
 */
export const PACKAGE = "@abb/demo";

export { SCENARIOS, findScenario, type Scenario, type Step } from "./scenarios.js";
export { formatShellResult, resolveShell, runShell, type ShellRun } from "./shell.js";
