import { randomUUID } from "node:crypto";
import { WORKSPACE, shellQuote, type CreateSandboxOptions, type ExecOptions, type ExecResult, type Sandbox, type SandboxProvider } from "./sandbox.js";

/**
 * Sandcovery cloud sandbox over its REST API (https://www.sandcovery.com/docs/sandboxes.md):
 *   POST   /api/v1/sandboxes                          { slug, ttl_seconds, egress? } -> Sandbox
 *   GET    /api/v1/sandboxes/{id}                     -> Sandbox (status creating | running | ...)
 *   POST   /api/v1/sandboxes/{id}/exec                { command, timeout_seconds } -> { exit_code, stdout, stderr }
 *   PUT    /api/v1/sandboxes/{id}/files/content?path= raw bytes (application/octet-stream)
 *   DELETE /api/v1/sandboxes/{id}
 *
 * Network: replays must never reach the internet. We first ask Sandcovery to deny all
 * egress. Some providers cannot (the sponsored Amazon EC2 pool answers 422 "unsupported"),
 * and blocking the whole machine with iptables also cuts the provider's own exec channel.
 * So on those providers every command runs in its own empty network namespace
 * (`unshare -n`): no interfaces, no DNS, while the control channel keeps working.
 */

const API = "https://www.sandcovery.com/api/v1";

interface SandcoveryConfig {
  apiKey: string;
  slug: string;
}

interface SandboxInfo {
  id?: string;
  status?: string;
  provider?: string | null;
  end_reason?: string | null;
}

class SandcoveryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function call<T>(
  cfg: SandcoveryConfig,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 120_000,
): Promise<T> {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      ...(body === undefined ? {} : { "content-type": raw ? "application/octet-stream" : "application/json" }),
      // A retry with the same key and body returns the same sandbox instead of a second one.
      ...(method === "POST" && path === "/sandboxes" ? { "idempotency-key": randomUUID() } : {}),
    },
    ...(body === undefined ? {} : { body: raw ? (body as Buffer) : JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    let code: string | undefined;
    let message = text.slice(0, 300);
    try {
      const err = JSON.parse(text) as { error?: string; message?: string };
      code = err.error;
      message = `${err.error ?? res.status}: ${(err.message ?? "").slice(0, 300)}`;
    } catch {
      /* not JSON (for example an HTML 413) */
    }
    throw new SandcoveryError(`Sandcovery ${method} ${path.split("?")[0]}: ${res.status} ${message}`, res.status, code);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export class SandcoverySandbox implements Sandbox {
  readonly runtime = "sandcovery" as const;
  private destroyed = false;

  constructor(
    private readonly cfg: SandcoveryConfig,
    readonly id: string,
    /** "provider" when Sandcovery denies egress itself, "namespace" when we isolate each command. */
    readonly isolation: "provider" | "namespace",
  ) {}

  async exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const run = argv.map(shellQuote).join(" ");
    const isolated = this.isolation === "namespace" ? `unshare -n -- ${run}` : run;
    const command = `cd ${shellQuote(opts.cwd ?? WORKSPACE)} && LANG=C LC_ALL=C TERM=dumb ${isolated}`;
    const timeoutSeconds = Math.ceil((opts.timeoutMs ?? 30_000) / 1000);
    try {
      const r = await call<{ exit_code?: number; stdout?: string; stderr?: string }>(
        this.cfg,
        "POST",
        `/sandboxes/${this.id}/exec`,
        { command, timeout_seconds: timeoutSeconds },
        (timeoutSeconds + 30) * 1000,
      );
      const exitCode = r.exit_code ?? 1;
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode, timedOut: exitCode === 137 };
    } catch (err) {
      return { stdout: "", stderr: (err as Error).message, exitCode: 127, timedOut: false };
    }
  }

  async uploadFile(bytes: Buffer, remotePath: string): Promise<void> {
    const dir = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
    const mk = await this.exec(["mkdir", "-p", dir], { cwd: "/" });
    if (mk.exitCode !== 0) throw new Error(`upload to Sandcovery failed: ${mk.stderr.trim()}`);
    await call(this.cfg, "PUT", `/sandboxes/${this.id}/files/content?path=${encodeURIComponent(remotePath)}`, bytes, 300_000);
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    await call(this.cfg, "DELETE", `/sandboxes/${this.id}`).catch(() => undefined); // TTL cleans up anyway
  }
}

export class SandcoveryProvider implements SandboxProvider {
  readonly name = "sandcovery" as const;
  constructor(
    private readonly cfg: SandcoveryConfig,
    private readonly pollMs = 2_000,
    private readonly readyTimeoutMs = 180_000,
  ) {
    if (!cfg.apiKey) throw new Error("SANDCOVERY_API_KEY is not set");
  }

  async create(opts: CreateSandboxOptions): Promise<Sandbox> {
    const base = {
      slug: this.cfg.slug,
      ttl_seconds: Math.min(86_400, Math.max(60, Math.floor(opts.ttlSeconds))),
    };
    let isolation: "provider" | "namespace" = "provider";
    let info: SandboxInfo;
    try {
      info = await call<SandboxInfo>(this.cfg, "POST", "/sandboxes", { ...base, egress: { mode: "deny_all" } });
    } catch (err) {
      // No provider on this route can deny egress: create it anyway and isolate each command.
      if (!(err instanceof SandcoveryError && err.status === 422 && err.code === "unsupported")) throw err;
      isolation = "namespace";
      info = await call<SandboxInfo>(this.cfg, "POST", "/sandboxes", base);
    }
    if (!info.id) throw new Error(`Sandcovery did not return a sandbox id: ${JSON.stringify(info).slice(0, 200)}`);
    const sandbox = new SandcoverySandbox(this.cfg, info.id, isolation);
    try {
      await this.waitUntilRunning(info);
      if (isolation === "namespace") {
        // Fail closed: if the namespace cannot be made, do not replay with network access.
        const probe = await sandbox.exec(["true"], { cwd: "/" });
        if (probe.exitCode !== 0) {
          throw new Error(`Sandcovery sandbox cannot isolate the network (unshare -n failed): ${probe.stderr.trim()}`);
        }
      }
      const mk = await sandbox.exec(["mkdir", "-p", WORKSPACE], { cwd: "/" });
      if (mk.exitCode !== 0) throw new Error(`Sandcovery sandbox setup failed: ${mk.stderr.trim()}`);
    } catch (err) {
      await sandbox.destroy();
      throw err;
    }
    return sandbox;
  }

  private async waitUntilRunning(first: SandboxInfo): Promise<void> {
    let info = first;
    const deadline = Date.now() + this.readyTimeoutMs;
    while (info.status === "creating") {
      if (Date.now() > deadline) throw new Error(`Sandcovery sandbox ${first.id} was not ready after ${this.readyTimeoutMs / 1000}s`);
      await new Promise((r) => setTimeout(r, this.pollMs));
      info = await call<SandboxInfo>(this.cfg, "GET", `/sandboxes/${first.id}`);
    }
    if (info.status !== "running") {
      throw new Error(`Sandcovery sandbox ${first.id} is ${info.status ?? "unknown"}${info.end_reason ? ` (${info.end_reason})` : ""}`);
    }
  }
}
