/**
 * A throwaway place to re-run recorded tool calls. Two implementations behind one
 * interface: Docker (local) and Sandcovery (cloud), chosen by SANDBOX_PROVIDER.
 * Nothing from the host is mounted: the only way in is uploadFile.
 */

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface ExecOptions {
  /** Working directory inside the sandbox. Default /workspace. */
  cwd?: string;
  timeoutMs?: number;
}

export interface Sandbox {
  readonly id: string;
  readonly runtime: "docker" | "sandcovery";
  /** How the network is cut off: by the provider/runtime, or per command in an empty network namespace. */
  readonly isolation?: "provider" | "namespace";
  /** Runs argv directly (no host shell). Never throws for a failing command. */
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Writes bytes to an absolute path inside the sandbox. */
  uploadFile(bytes: Buffer, remotePath: string): Promise<void>;
  /** Idempotent. Also happens on its own when the TTL runs out. */
  destroy(): Promise<void>;
}

export interface CreateSandboxOptions {
  /** The sandbox destroys itself after this long, even if we crash. */
  ttlSeconds: number;
}

export interface SandboxProvider {
  readonly name: "docker" | "sandcovery";
  create(opts: CreateSandboxOptions): Promise<Sandbox>;
}

export const WORKSPACE = "/workspace";

/** POSIX single-quote escaping, for providers whose exec takes one command string. */
export function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
