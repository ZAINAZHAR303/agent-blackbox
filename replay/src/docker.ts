import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKSPACE, type CreateSandboxOptions, type ExecOptions, type ExecResult, type Sandbox, type SandboxProvider } from "./sandbox.js";

/** Runs the docker CLI with an argument array (never through a host shell). */
function docker(args: string[], timeoutMs = 120_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { windowsHide: true });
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

export async function dockerAvailable(): Promise<boolean> {
  const r = await docker(["info", "--format", "{{.ServerVersion}}"], 15_000);
  return r.exitCode === 0 && r.stdout.trim().length > 0;
}

/**
 * Local Docker sandbox, locked down: no network, capped memory/CPU/processes, no host
 * mounts, removed on exit. The container's main process is `sleep <ttl>`, so it ends
 * and is removed by itself when the TTL runs out, even if this process dies.
 */
export class DockerSandbox implements Sandbox {
  readonly runtime = "docker" as const;
  private destroyed = false;

  private constructor(readonly id: string) {}

  static async create(image: string, opts: CreateSandboxOptions): Promise<DockerSandbox> {
    const r = await docker(
      [
        "run", "-d", "--rm",
        "--network", "none",
        "--memory", "512m", "--cpus", "1", "--pids-limit", "256",
        "--label", "abb.replay=1",
        "-w", WORKSPACE,
        image,
        "sh", "-c", `mkdir -p ${WORKSPACE} && sleep ${Math.max(60, Math.floor(opts.ttlSeconds))}`,
      ],
      300_000, // first run may pull the image
    );
    const id = r.stdout.trim();
    if (r.exitCode !== 0 || !id) throw new Error(`docker run failed: ${(r.stderr || r.stdout).trim()}`);
    return new DockerSandbox(id);
  }

  async exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return docker(
      ["exec", "-w", opts.cwd ?? WORKSPACE, "-e", "LANG=C", "-e", "LC_ALL=C", "-e", "TERM=dumb", this.id, ...argv],
      opts.timeoutMs ?? 30_000,
    );
  }

  async uploadFile(bytes: Buffer, remotePath: string): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "abb-upload-"));
    try {
      const local = join(dir, "upload.bin");
      writeFileSync(local, bytes);
      const r = await docker(["cp", local, `${this.id}:${remotePath}`]);
      if (r.exitCode !== 0) throw new Error(`docker cp failed: ${r.stderr.trim()}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    await docker(["rm", "-f", this.id], 30_000);
  }
}

export class DockerProvider implements SandboxProvider {
  readonly name = "docker" as const;
  constructor(private readonly image: string) {}
  async create(opts: CreateSandboxOptions): Promise<Sandbox> {
    return DockerSandbox.create(this.image, opts);
  }
}
