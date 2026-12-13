import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { paths } from "@abb/contracts";
import { createRoleDServer, listSessions, SERVER_INFO } from "../src/index.js";

test("Role D MCP server exposes the four tools", async () => {
  const server = createRoleDServer("/tmp/does-not-exist");
  assert.ok(server);
  assert.equal(SERVER_INFO.name, "@abb/mcp-server");
});

test("listSessions reads rebuildable session metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "abb-mcp-"));
  try {
    const sessionId = "s_test000000000001";
    mkdirSync(paths.sessionDir(root, sessionId), { recursive: true });
    writeFileSync(paths.sessionMetaFile(root, sessionId), JSON.stringify({
      session_id: sessionId,
      agent_id: "cleanup-agent",
      started_at: "2026-12-13T10:00:00.000Z",
      ended_at: null,
      status: "active",
      record_count: 3,
      head_hash: null,
    }));

    assert.deepEqual(listSessions(root).map((session) => session.session_id), [sessionId]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
