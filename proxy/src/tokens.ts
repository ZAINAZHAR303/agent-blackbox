import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { newAgentToken, paths } from "@abb/contracts";
import { sha256 } from "./recorder.js";

/**
 * Per-agent proxy tokens. Identity comes from the token, never from what the agent says.
 * tokens.json maps sha256(token) -> agent_id; raw tokens are shown once and never stored.
 */

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

type TokenFile = Record<string, string>;

function readTokens(dataDir: string): TokenFile {
  const file = paths.tokensFile(dataDir);
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as TokenFile;
}

function writeTokens(dataDir: string, tokens: TokenFile): void {
  const file = paths.tokensFile(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(tokens, null, 2) + "\n");
  try {
    chmodSync(file, 0o600); // owner-only on Linux/macOS; no effect on Windows
  } catch {
    /* best effort */
  }
}

export function validateAgentId(agentId: string): void {
  if (!AGENT_ID_RE.test(agentId)) {
    throw new Error(`agent id "${agentId}" must be 1-64 letters, digits, "-" or "_", starting with a letter or digit`);
  }
}

/** Creates a new token for agentId and returns it. This is the only time it is visible. */
export function createToken(dataDir: string, agentId: string): string {
  validateAgentId(agentId);
  const token = newAgentToken();
  const tokens = readTokens(dataDir);
  tokens[sha256(token)] = agentId;
  writeTokens(dataDir, tokens);
  return token;
}

/** The agent_id for a token, or null if the token is unknown. */
export function resolveToken(dataDir: string, token: string | undefined): string | null {
  if (!token) return null;
  return readTokens(dataDir)[sha256(token.trim())] ?? null;
}

/** Agent ids that have at least one token, with how many each has. */
export function listAgents(dataDir: string): Array<{ agent_id: string; tokens: number }> {
  const counts = new Map<string, number>();
  for (const agentId of Object.values(readTokens(dataDir))) counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
  return [...counts].map(([agent_id, tokens]) => ({ agent_id, tokens })).sort((a, b) => a.agent_id.localeCompare(b.agent_id));
}

/** Removes every token of agentId. Returns how many were removed. */
export function revokeAgent(dataDir: string, agentId: string): number {
  const tokens = readTokens(dataDir);
  let removed = 0;
  for (const [hash, id] of Object.entries(tokens)) {
    if (id === agentId) {
      delete tokens[hash];
      removed += 1;
    }
  }
  if (removed) writeTokens(dataDir, tokens);
  return removed;
}
