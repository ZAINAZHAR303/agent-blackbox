import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  GENESIS_PREV_HASH,
  type BlackBoxRecord,
  exposedToolName,
  isHash,
  newAgentToken,
  newSessionId,
  parseExposedToolName,
  paths,
} from "@abb/contracts";

const examples = (name: string) => fileURLToPath(new URL(`../examples/${name}`, import.meta.url));

test("example session follows the record contract", () => {
  const records = readFileSync(examples("session.example.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as BlackBoxRecord);

  assert.equal(records[0]?.type, "genesis");
  assert.equal(records[0]?.prev_hash, GENESIS_PREV_HASH);
  records.forEach((r, i) => {
    assert.equal(r.seq, i, "seq starts at 0 with no gaps");
    assert.ok(isHash(r.hash), `record ${i} hash format`);
    if (i > 0) assert.equal(r.prev_hash, records[i - 1]?.hash, `record ${i} links to previous`);
    if (r.type === "result") {
      const intent = records[r.intent_seq];
      assert.equal(intent?.type, "intent", `result ${i} points at an intent`);
    }
  });
  assert.equal(records.at(-1)?.type, "session_end");
});

test("tool names round-trip through the server__tool form", () => {
  assert.equal(exposedToolName("shell", "run_command"), "shell__run_command");
  assert.deepEqual(parseExposedToolName("shell__run_command"), { server: "shell", tool: "run_command" });
  assert.equal(parseExposedToolName("no_separator"), null);
});

test("ids and blob paths have the agreed formats", () => {
  assert.match(newSessionId(), /^s_[0-9a-f]{16}$/);
  assert.match(newAgentToken(), /^bbt_[0-9a-f]{48}$/);
  const hash = `sha256:ab${"c".repeat(62)}` as const;
  assert.match(paths.blobFile("/data", hash).replaceAll("\\", "/"), /\/blobs\/sha256\/ab\/c{62}$/);
});
