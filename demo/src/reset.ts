/**
 * npm run demo:reset          fresh workspace copy + empty outbox + demo agent token
 * npm run demo:reset -- --all also clears recorded sessions, blobs, rules, proofs, approvals
 *                             and replays from the data dir (keeps the signing key and tokens)
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createToken, resolveToken } from "@abb/proxy";
import { DEMO_AGENT_ID, demoDataDir, outboxFile, sessionsIndexFile, templateDir, tokenFile, workspaceDir } from "./paths.js";

const root = resolve(demoDataDir());

rmSync(workspaceDir, { recursive: true, force: true });
cpSync(templateDir, workspaceDir, { recursive: true });
rmSync(outboxFile, { force: true });
console.log(`Workspace reset: ${workspaceDir}`);

if (process.argv.includes("--all")) {
  for (const dir of ["sessions", "blobs", "policies", "approvals", "replays", "anchor-repo"]) {
    rmSync(join(root, dir), { recursive: true, force: true });
  }
  rmSync(sessionsIndexFile(root), { force: true });
  console.log(`Cleared recorded sessions, rules, proofs, approvals and replays in ${root} (keys and tokens kept)`);
}

mkdirSync(root, { recursive: true });
const existing = existsSync(tokenFile(root)) ? readFileSync(tokenFile(root), "utf8").trim() : "";
if (existing && resolveToken(root, existing) === DEMO_AGENT_ID) {
  console.log(`Demo agent token: ready (${tokenFile(root)})`);
} else {
  writeFileSync(tokenFile(root), createToken(root, DEMO_AGENT_ID) + "\n");
  console.log(`Demo agent token: created for "${DEMO_AGENT_ID}" (${tokenFile(root)})`);
}
console.log("Next: npm run demo -- day1 day2 incident");
