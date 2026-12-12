import { ChainWriter } from "@abb/chain";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { BlackBoxProxy } from "./proxy.js";
import { resolveToken } from "./tokens.js";
import { loadGuard } from "./guard-loader.js";
import { anchorerFromEnv } from "./anchoring.js";
import { log } from "./log.js";

export interface RunProxyOptions {
  configPath: string;
  dataDir: string;
  /** The agent's proxy token (BLACKBOX_TOKEN). Required: no valid token, no session. */
  token: string | undefined;
}

export class AuthError extends Error {}

/**
 * Runs the proxy over stdio until the agent disconnects. The agent launches this
 * process as its MCP server; stdout carries MCP, logs go to stderr.
 */
export async function runStdioProxy(opts: RunProxyOptions): Promise<void> {
  const agentId = resolveToken(opts.dataDir, opts.token);
  if (!agentId) {
    throw new AuthError(
      opts.token
        ? "BLACKBOX_TOKEN is not a known token. Create one with: blackbox token <agent_id>"
        : "BLACKBOX_TOKEN is not set. Create a token with: blackbox token <agent_id>, then pass it to the agent's MCP config as env BLACKBOX_TOKEN",
    );
  }

  const config = loadConfig(opts.configPath);
  const guard = await loadGuard(config, opts.dataDir);
  // Signed chain: creates the Ed25519 key on first use (see `blackbox keys`).
  const chain = ChainWriter.forDataDir(opts.dataDir);
  // Automatic anchoring, when ANCHOR_REPO_URL or ANCHOR_REPO_DIR is set.
  const anchorer = anchorerFromEnv(process.env, opts.dataDir);
  if (anchorer) log(`anchoring the chain head every ${anchorer.everyN} records and at session end`);
  const proxy = new BlackBoxProxy({
    config,
    dataDir: opts.dataDir,
    agentId,
    guard,
    chain,
    // The agent's client kills this process ~2 s after it disconnects; the final push must outlive us.
    ...(anchorer ? { anchorer, anchorFinalInBackground: true } : {}),
  });
  await proxy.start();

  const stop = (reason: "proxy_shutdown" | "client_closed") => {
    void proxy.shutdown(reason).finally(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("proxy_shutdown"));
  process.on("SIGTERM", () => stop("proxy_shutdown"));
  process.stdin.on("end", () => stop("client_closed"));

  await proxy.connect(new StdioServerTransport());
}

/** Shared fatal handler for entry points. */
export function exitWithError(err: unknown): never {
  log(err instanceof AuthError ? `refused: ${err.message}` : `fatal: ${(err as Error)?.stack ?? err}`);
  process.exit(1);
}
