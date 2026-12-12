import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Shared by the demo shell server AND the replay engine: the same command run in the same
 * files must produce byte-identical output, so a replayed result hashes the same as the
 * recorded one unless something really changed.
 */

export interface ShellRun {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

/** MCP tools/call result for a shell run. Deterministic: no timings, no paths, no PIDs. */
export function formatShellResult(run: ShellRun): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  const parts: string[] = [];
  if (run.stdout) parts.push(run.stdout.replace(/\r\n/g, "\n").trimEnd());
  if (run.stderr) parts.push(`stderr:\n${run.stderr.replace(/\r\n/g, "\n").trimEnd()}`);
  parts.push(run.timedOut ? "[timed out]" : `[exit code ${run.exitCode}]`);
  return { content: [{ type: "text", text: parts.join("\n") }], isError: run.timedOut || run.exitCode !== 0 };
}

/**
 * The POSIX shell to use. On Windows the plain `bash` on PATH is often the WSL launcher,
 * so Git Bash is looked up explicitly. Override with BLACKBOX_DEMO_SHELL.
 */
export function resolveShell(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BLACKBOX_DEMO_SHELL?.trim()) return env.BLACKBOX_DEMO_SHELL.trim();
  if (process.platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")];
    for (const root of roots) {
      if (!root) continue;
      const candidate = join(root, "Git", "bin", "bash.exe");
      if (existsSync(candidate)) return candidate;
    }
    throw new Error("Git Bash not found. Install Git for Windows or set BLACKBOX_DEMO_SHELL to a POSIX shell.");
  }
  return "/bin/sh";
}

/** Runs `cmd` with a POSIX shell in `cwd`. Never throws for a failing command. */
export function runShell(cmd: string, cwd: string, opts: { timeoutMs?: number; shell?: string } = {}): Promise<ShellRun> {
  const shell = opts.shell ?? resolveShell();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return new Promise((resolve) => {
    const child = spawn(shell, ["-c", cmd], {
      cwd,
      // Stable output: no colours, C locale, no user profile.
      env: { ...process.env, LANG: "C", LC_ALL: "C", TERM: "dumb", NO_COLOR: "1" },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}${err.message}`, exitCode: 127, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1, timedOut });
    });
  });
}
