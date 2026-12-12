/**
 * Background process for the FINAL anchor of a session. The proxy starts it detached at
 * shutdown, because MCP clients kill the proxy about 2 s after disconnecting and a
 * `git push` can take longer. Anchors whatever is last on disk (the session_end record).
 *
 *   node anchor-final.js <dataDir> <sessionId>
 * Reads ANCHOR_REPO_URL / ANCHOR_REPO_DIR from the environment like the proxy does.
 */
import { anchorConfigFromEnv, anchorSession } from "@abb/anchor";

const [dataDir, sessionId] = process.argv.slice(2);
if (!dataDir || !sessionId) {
  process.stderr.write("usage: anchor-final <dataDir> <sessionId>\n");
  process.exit(2);
}
const cfg = anchorConfigFromEnv(process.env, dataDir);
if (!cfg) process.exit(0);
try {
  const r = anchorSession(cfg, dataDir, sessionId);
  process.stderr.write(`[blackbox] final anchor ${sessionId} seq ${r.seq} (${r.ref.slice(0, 8)}${r.pushed ? ", pushed" : ", local only"})\n`);
  if (r.warning) process.stderr.write(`[blackbox] anchor warning: ${r.warning}\n`);
} catch (err) {
  process.stderr.write(`[blackbox] final anchor failed for ${sessionId}: ${(err as Error).message}\n`);
  process.exit(1);
}
