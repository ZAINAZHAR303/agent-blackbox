import { formatShellResult } from "@abb/demo";
import type { Sandbox } from "./sandbox.js";

/**
 * How to re-run a "local" tool inside the sandbox. An adapter must rebuild the tool's
 * result in exactly the shape the real tool returned, so its hash can be compared with
 * the recorded result_hash. "external" tools never need an adapter: replay serves their
 * recorded response.
 */
export interface ToolAdapter {
  readonly name: string;
  matches(server: string, tool: string, args: Record<string, unknown>): boolean;
  /** Returns the replayed tools/call result payload. */
  replay(sandbox: Sandbox, args: Record<string, unknown>): Promise<unknown>;
}

/**
 * Any `run_command { cmd }` tool backed by a POSIX shell (the demo shell server and
 * look-alikes). Uses bash in the sandbox, like Git Bash on Windows, and the shell
 * server's own formatter, so identical output gives an identical hash.
 */
export const shellRunCommand: ToolAdapter = {
  name: "shell.run_command",
  matches: (_server, tool, args) => tool === "run_command" && typeof args.cmd === "string",
  async replay(sandbox, args) {
    const run = await sandbox.exec(["bash", "-c", String(args.cmd)], { timeoutMs: 20_000 });
    return formatShellResult(run);
  },
};

export const DEFAULT_ADAPTERS: ToolAdapter[] = [shellRunCommand];
