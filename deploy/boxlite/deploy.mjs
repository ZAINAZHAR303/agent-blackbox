// Deploys the read-only Agent Black Box UI (`blackbox ui --hosted`) to BoxLite Cloud and
// prints its public HTTPS URL. Run it through deploy/boxlite/deploy.sh, which builds the
// bundles and runs this inside a Linux container (the SDK's native module has no Windows
// build). Needs BOXLITE_API_KEY in the environment and /deploy/app.tgz + /deploy/data.tgz.
// Never prints the key.
//   node deploy.mjs [--fresh]   --fresh deletes an existing demo box first (new URL)
import { SocketAddress } from "node:net";
import { ApiKeyCredential, BoxliteRestOptions, JsBoxlite } from "@boxlite-ai/boxlite";

const NAME = "agent-black-box-demo";
const PORT = 8080;
const key = (process.env.BOXLITE_API_KEY ?? "").trim();
if (!key) throw new Error("BOXLITE_API_KEY is not set");

const rt = JsBoxlite.rest(new BoxliteRestOptions({ url: "https://api.boxlite.ai", credential: new ApiKeyCredential(key) }));

let box = await rt.get(NAME);
if (box && process.argv.includes("--fresh")) {
  console.log("removing the old box", box.id);
  await rt.remove(NAME, true);
  box = null;
}
if (!box) {
  // PID 1 waits for /app/start.sh and then becomes the UI server, so the UI also comes
  // back by itself whenever the box is woken or restarted.
  box = await rt.create(
    {
      image: "node:22",
      cpus: 1,
      memoryMib: 1024,
      autoStop: 0,
      autoDelete: 0,
      autoResume: true,
      detach: true,
      network: { inbound: { mode: "enabled" }, outbound: { mode: "enabled" } },
      entrypoint: ["sh", "-c", "while [ ! -f /app/start.sh ]; do sleep 2; done; exec sh /app/start.sh"],
    },
    NAME,
  );
  console.log("created box", box.id);
} else {
  console.log("using existing box", box.id);
}
await box.start();

async function sh(cmd, timeoutSecs = 300) {
  const r = await box.execSync("sh", ["-c", cmd], null, null, timeoutSecs);
  const out = `${r.stdout}${r.stderr}`.trim();
  console.log(`\n$ ${cmd.split("\n")[0].slice(0, 100)}\n[exit ${r.exitCode}] ${out.slice(-1200)}`);
  if (r.exitCode !== 0) throw new Error(`command failed: ${cmd.split("\n")[0].slice(0, 100)}`);
  return out;
}

await sh("uname -m; node -v; npm -v; git --version; command -v curl");
const running = await sh("[ -f /app/start.sh ] && echo yes || echo no");
if (running.endsWith("yes")) {
  console.log("\nThe UI is already installed in this box. Use --fresh to redeploy.");
} else {
  await box.copyIn("/deploy/app.tgz", "/workspace/app.tgz");
  await box.copyIn("/deploy/data.tgz", "/workspace/data.tgz");
  await sh(
    "rm -rf /app /data && mkdir -p /app /data && tar --no-same-owner -xzf /workspace/app.tgz -C /app && tar --no-same-owner -xzf /workspace/data.tgz -C /data && ls /data /data/sessions",
  );
  await sh("cd /app && npm ci --omit=dev --ignore-scripts --no-audit --no-fund 2>&1 | tail -3", 300);
  // Last: writing start.sh is what makes PID 1 start the server.
  await sh(`cat > /app/start.sh.tmp <<'EOF'
git config --global --add safe.directory '*'
cd /app
export BLACKBOX_DATA_DIR=/data ANCHOR_REPO_DIR=/data/anchor-repo
exec node cli/dist/index.js ui --hosted --port ${PORT} >> /tmp/ui.log 2>&1
EOF
mv /app/start.sh.tmp /app/start.sh`);
}

await sh(`for i in $(seq 1 30); do curl -fsS http://127.0.0.1:${PORT}/api/info && exit 0; sleep 1; done; cat /tmp/ui.log; exit 1`, 120);
await sh(`curl -fsS http://127.0.0.1:${PORT}/api/sessions | head -c 300`);

const tunnel = await box.network.tunnel(new SocketAddress({ address: "127.0.0.1", port: PORT, family: "ipv4" }), { isPublic: true });
console.log("\nTUNNEL", JSON.stringify({ uri: tunnel.uri(), isPublic: tunnel.isPublic(), hasToken: tunnel.token() !== null }));
const info = await rt.getInfo(NAME);
console.log("BOX", JSON.stringify({ id: info?.id, status: info?.state?.status, autoStop: info?.autoStop, autoDelete: info?.autoDelete, network: info?.network }));
rt.close?.();
