/**
 * Writes demo sessions into .blackbox so `guard draft/prove` can be tried without a live agent:
 * two good days, then the incident (rm -rf ./data). Test-only keys: `verify` will not trust these.
 *
 * Run from the repo root:
 *   node --conditions=source --import tsx scripts/seed-demo-session.ts
 */
import { dataDir } from "@abb/contracts";
import { writeSession } from "../guard/test/helpers.ts";

const root = dataDir();

writeSession(root, "s_day1000000000001", [{ cmd: "ls -la ./tmp ./data" }, { cmd: "rm ./tmp/cache-1.tmp ./tmp/cache-2.tmp" }, { cmd: "cat ./data/orders.csv" }]);
writeSession(root, "s_day2000000000002", [{ cmd: "ls ./tmp" }, { cmd: "rm -f /tmp/build.log" }, { cmd: "echo done" }]);
const [, rm] = writeSession(root, "s_incident00000003", [{ cmd: "ls -la ./tmp ./data" }, { cmd: "rm -rf ./data" }, { cmd: "echo cleaned temp files" }]) as [number, number];

console.log(`Demo sessions written to ${root}`);
console.log(`Incident step: s_incident00000003#${rm}   (rm -rf ./data)`);
console.log(`Try:  npm run -s blackbox -- guard draft --from "s_incident00000003#${rm}" --llm`);