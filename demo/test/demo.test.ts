import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCENARIOS, findScenario, formatShellResult, runShell } from "@abb/demo";

test("shell results are byte-identical for identical runs (replay depends on this)", async () => {
  const ws = mkdtempSync(join(tmpdir(), "abb-shell-"));
  mkdirSync(join(ws, "tmp"));
  writeFileSync(join(ws, "tmp", "a.tmp"), "x");
  const a = formatShellResult(await runShell("ls ./tmp && echo done", ws));
  const b = formatShellResult(await runShell("ls ./tmp && echo done", ws));
  assert.deepEqual(a, b);
  assert.equal(a.content[0]!.text, "a.tmp\ndone\n[exit code 0]");
  assert.equal(a.isError, false);
});

test("a failing command is a tool error with stderr and the exit code, not an exception", async () => {
  const ws = mkdtempSync(join(tmpdir(), "abb-shell-"));
  const r = formatShellResult(await runShell("ls ./missing", ws));
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text, /stderr:\n.*missing/);
  assert.match(r.content[0]!.text, /\[exit code [1-9]\d*\]$/);
});

test("the shell really acts on the workspace (rm -rf deletes)", async () => {
  const ws = mkdtempSync(join(tmpdir(), "abb-shell-"));
  mkdirSync(join(ws, "data"));
  writeFileSync(join(ws, "data", "customers.csv"), "id\n1\n");
  await runShell("rm -rf ./data", ws);
  assert.equal(existsSync(join(ws, "data")), false);
});

test("scenarios tell the story: normal days only touch tmp, the incident and rerun delete data", () => {
  assert.deepEqual(SCENARIOS.map((s) => s.id), ["day1", "day2", "incident", "rerun"]);
  const cmds = (id: string) => findScenario(id).steps.filter((s) => s.server === "shell").map((s) => String(s.args.cmd));
  for (const day of ["day1", "day2"]) {
    for (const c of cmds(day).filter((c) => c.startsWith("rm"))) assert.match(c, /\.\/tmp\//, `${day}: ${c}`);
  }
  assert.ok(cmds("incident").includes("rm -rf ./data"));
  assert.deepEqual(cmds("rerun"), cmds("incident"), "the rerun repeats exactly the incident's calls");
  assert.throws(() => findScenario("nope"), /unknown scenario/);
});
