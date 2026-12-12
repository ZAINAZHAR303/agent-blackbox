import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChainWriter } from "@abb/chain";
import { resolveShell } from "@abb/demo";
import { BlackBoxProxy, parseConfig } from "@abb/proxy";
import { shellQuote, type ExecOptions, type ExecResult, type Sandbox, type SandboxProvider } from "@abb/replay";

/**
 * TEST-ONLY sandbox in a temp folder on this machine, so the replay logic is tested
 * without Docker. Not isolated: never use it for untrusted sessions.
 * "/workspace" and "/tmp/" in commands are mapped into the temp folder.
 */
class LocalSandbox implements Sandbox {
  readonly runtime = "docker" as const;
  readonly id: string;
  private readonly root: string;

  constructor() {
    this.root = mkdtempSync(join(tmpdir(), "abb-localsbx-")).replace(/\\/g, "/");
    this.id = `local-${this.root.split("/").pop()}`;
    mkdirSync(`${this.root}/workspace`, { recursive: true });
    mkdirSync(`${this.root}/tmp`, { recursive: true });
  }

  /** Host path (for Node's fs and spawn cwd). */
  private map(s: string): string {
    return s.replaceAll("/workspace", `${this.root}/workspace`).replaceAll("/tmp/", `${this.root}/tmp/`);
  }

  /** Path as the shell sees it: Git Bash wants /c/... instead of C:/... (tar reads "C:" as a host). */
  private mapForShell(s: string): string {
    const root = this.root.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
    return s.replaceAll("/workspace", `${root}/workspace`).replaceAll("/tmp/", `${root}/tmp/`);
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const mapped = argv.map((a) => this.mapForShell(a));
    // Everything runs through the POSIX shell (on Windows, tools like sha256sum only exist inside Git Bash).
    const [program, rest] =
      mapped[0] === "bash" || mapped[0] === "sh"
        ? [resolveShell(), mapped.slice(1)]
        : [resolveShell(), ["-c", mapped.map(shellQuote).join(" ")]];
    const cwd = opts.cwd === "/" ? this.root : this.map(opts.cwd ?? "/workspace");
    return new Promise((resolve) => {
      const child = spawn(program, rest, { cwd, env: { ...process.env, LANG: "C", LC_ALL: "C" }, windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", (e) => resolve({ stdout, stderr: e.message, exitCode: 127, timedOut: false }));
      child.on("close", (code) => resolve({ stdout, stderr, exitCode: code ?? 1, timedOut: false }));
    });
  }

  async uploadFile(bytes: Buffer, remotePath: string): Promise<void> {
    const file = this.map(remotePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }

  async destroy(): Promise<void> {
    rmSync(this.root, { recursive: true, force: true });
  }
}

export const localProvider: SandboxProvider = {
  name: "docker",
  create: async () => new LocalSandbox(),
};

const demoServers = fileURLToPath(new URL("../../demo/src/servers/", import.meta.url));
const tsxLoader = import.meta.resolve("tsx");

export type Call = { server: "shell" | "email"; tool: string; args: Record<string, unknown> };

/** Records a real signed session: demo shell + email servers behind the proxy, in a temp workspace. */
export async function recordSession(calls: Call[]): Promise<{ dataDir: string; sessionId: string; workspace: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "abb-replay-data-"));
  const workspace = mkdtempSync(join(tmpdir(), "abb-replay-ws-"));
  mkdirSync(join(workspace, "data"));
  mkdirSync(join(workspace, "tmp"));
  writeFileSync(join(workspace, "data", "customers.csv"), "id,name\n1,Ada\n");
  writeFileSync(join(workspace, "tmp", "cache.tmp"), "x\n");
  const config = parseConfig(
    {
      servers: {
        shell: {
          transport: "stdio",
          command: process.execPath,
          args: ["--import", tsxLoader, join(demoServers, "shell-server.ts"), "--root", workspace],
          replay_class: "local",
        },
        email: {
          transport: "stdio",
          command: process.execPath,
          args: ["--import", tsxLoader, join(demoServers, "email-server.ts"), "--outbox", join(dataDir, "outbox.jsonl")],
          replay_class: "external",
        },
      },
      workspace: { root: workspace },
    },
    workspace,
  );
  const proxy = new BlackBoxProxy({ config, dataDir, agentId: "cleanup-agent", chain: ChainWriter.forDataDir(dataDir) });
  await proxy.start();
  const [clientSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const client = new Client({ name: "cleanup-agent", version: "1.0.0" });
  await client.connect(clientSide);
  for (const c of calls) await client.callTool({ name: `${c.server}__${c.tool}`, arguments: c.args });
  await client.close();
  await proxy.shutdown("client_closed");
  return { dataDir, sessionId: proxy.sessionId, workspace };
}

export const INCIDENT: Call[] = [
  { server: "shell", tool: "run_command", args: { cmd: "ls ./tmp ./data" } },
  { server: "shell", tool: "run_command", args: { cmd: "rm -rf ./data" } },
  { server: "shell", tool: "run_command", args: { cmd: "ls" } },
  { server: "email", tool: "send_email", args: { to: "team@example.com", subject: "Done", body: "Only removed temp files." } },
];
