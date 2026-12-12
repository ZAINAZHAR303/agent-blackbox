import { randomUUID } from "node:crypto";
import { WORKSPACE, shellQuote, type CreateSandboxOptions, type ExecOptions, type ExecResult, type Sandbox, type SandboxProvider } from "./sandbox.js";

/**
 * Sandcovery cloud sandbox over its REST API (https://www.sandcovery.com/docs):
 *   POST   /api/v1/sandboxes             { slug, ttl_seconds, egress }  -> { id, ... }
 *   POST   /api/v1/sandboxes/{id}/exec   { command, timeout_seconds }   -> { exit_code, stdout, stderr }
 *   DELETE /api/v1/sandboxes/{id}
 * Egress is denied: replays never reach the internet. Files are uploaded through exec
 * (base64 chunks), which only needs the documented exec endpoint.
 */

const API = "https://www.sandcovery.com/api/v1";
const UPLOAD_CHUNK = 48_000; // base64 characters per exec call

interface SandcoveryConfig {
  apiKey: string;
  slug: string;
}

async function call<T>(cfg: SandcoveryConfig, method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      "content-type": "application/json",
      ...(method === "POST" && path === "/sandboxes" ? { "idempotency-key": randomUUID() } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Sandcovery ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export class SandcoverySandbox implements Sandbox {
  readonly runtime = "sandcovery" as const;
  private destroyed = false;

  constructor(
    private readonly cfg: SandcoveryConfig,
    readonly id: string,
  ) {}

  async exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const command = `cd ${shellQuote(opts.cwd ?? WORKSPACE)} && LANG=C LC_ALL=C TERM=dumb ${argv.map(shellQuote).join(" ")}`;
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
    const b64 = bytes.toString("base64");
    const tmp = `${remotePath}.b64`;
    await this.exec(["sh", "-c", `mkdir -p "$(dirname ${shellQuote(remotePath)})" && : > ${shellQuote(tmp)}`], { cwd: "/" });
    for (let i = 0; i < b64.length; i += UPLOAD_CHUNK) {
      const chunk = b64.slice(i, i + UPLOAD_CHUNK);
      const r = await this.exec(["sh", "-c", `printf %s ${shellQuote(chunk)} >> ${shellQuote(tmp)}`], { cwd: "/" });
      if (r.exitCode !== 0) throw new Error(`upload to Sandcovery failed: ${r.stderr.trim()}`);
    }
    const r = await this.exec(["sh", "-c", `base64 -d ${shellQuote(tmp)} > ${shellQuote(remotePath)} && rm ${shellQuote(tmp)}`], { cwd: "/" });
    if (r.exitCode !== 0) throw new Error(`upload to Sandcovery failed: ${r.stderr.trim()}`);
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    await call(this.cfg, "DELETE", `/sandboxes/${this.id}`).catch(() => undefined); // TTL cleans up anyway
  }
}

export class SandcoveryProvider implements SandboxProvider {
  readonly name = "sandcovery" as const;
  constructor(private readonly cfg: SandcoveryConfig) {
    if (!cfg.apiKey) throw new Error("SANDCOVERY_API_KEY is not set");
  }

  async create(opts: CreateSandboxOptions): Promise<Sandbox> {
    const created = await call<{ id?: string; sandbox?: { id?: string } }>(this.cfg, "POST", "/sandboxes", {
      slug: this.cfg.slug,
      ttl_seconds: Math.min(86_400, Math.max(60, Math.floor(opts.ttlSeconds))),
      egress: { mode: "deny_all" },
    });
    const id = created.id ?? created.sandbox?.id;
    if (!id) throw new Error(`Sandcovery did not return a sandbox id: ${JSON.stringify(created).slice(0, 200)}`);
    const sandbox = new SandcoverySandbox(this.cfg, id);
    await sandbox.exec(["mkdir", "-p", WORKSPACE], { cwd: "/" });
    return sandbox;
  }
}
