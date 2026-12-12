import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ReplayClass } from "@abb/contracts";

/** One upstream MCP tool server, as written in servers.json. */
export interface ServerConfig {
  transport: "stdio";
  command: string;
  args?: string[];
  /** Extra environment variables, merged on top of the SDK's safe default environment. */
  env?: Record<string, string>;
  /** Working directory, relative to the config file. Defaults to the config file's folder. */
  cwd?: string;
  replay_class?: ReplayClass;
}

export interface ProxyConfig {
  servers: Record<string, ServerConfig>;
  /** "<server>.<tool>" -> overrides */
  tool_overrides?: Record<string, { replay_class?: ReplayClass }>;
  workspace?: {
    root: string;
    /** Default true when a root is set. */
    snapshot_on_start?: boolean;
    /** Names left out of the snapshot. Default: .git, node_modules, .blackbox */
    exclude?: string[];
  };
  policy_file?: string;
  /** Per-call timeout for upstream tools. Default 60 s. */
  call_timeout_ms?: number;
  /** How long a require_approval call waits for a human. Default 45 s (MCP clients often time out at 60 s). */
  approval_timeout_ms?: number;
}

export interface LoadedConfig extends ProxyConfig {
  /** Absolute folder of the config file; relative paths resolve from here. */
  baseDir: string;
}

const SERVER_NAME_RE = /^[A-Za-z0-9-]+$/;

export function parseConfig(raw: unknown, baseDir: string): LoadedConfig {
  if (!raw || typeof raw !== "object") throw new Error("config: expected a JSON object");
  const cfg = raw as ProxyConfig;
  if (!cfg.servers || typeof cfg.servers !== "object" || Object.keys(cfg.servers).length === 0) {
    throw new Error('config: "servers" must list at least one server');
  }
  for (const [name, s] of Object.entries(cfg.servers)) {
    // No "_" so that "<server>__<tool>" always splits unambiguously.
    if (!SERVER_NAME_RE.test(name)) {
      throw new Error(`config: server name "${name}" may only use letters, digits and "-"`);
    }
    if (s.transport !== "stdio") {
      throw new Error(`config: server "${name}": only "stdio" transport is supported so far`);
    }
    if (!s.command) throw new Error(`config: server "${name}" needs a "command"`);
    if (s.replay_class && s.replay_class !== "local" && s.replay_class !== "external") {
      throw new Error(`config: server "${name}": replay_class must be "local" or "external"`);
    }
  }
  return { ...cfg, baseDir };
}

export function loadConfig(file: string): LoadedConfig {
  const abs = resolve(file);
  const json = JSON.parse(readFileSync(abs, "utf8")) as unknown;
  return parseConfig(json, dirname(abs));
}

/** Tool override wins, then the server's setting, then "local". */
export function replayClassFor(cfg: ProxyConfig, server: string, tool: string): ReplayClass {
  return (
    cfg.tool_overrides?.[`${server}.${tool}`]?.replay_class ??
    cfg.servers[server]?.replay_class ??
    "local"
  );
}
