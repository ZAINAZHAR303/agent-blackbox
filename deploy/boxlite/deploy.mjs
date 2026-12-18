// Deploys Agent Black Box to BoxLite Cloud: the read-only UI (`blackbox ui --hosted`) on a
// public HTTPS URL, and the hosted gateway (agents connect over MCP Streamable HTTP, no
// install) on a secret URL that is written to /deploy/gateway-url.txt, never printed.
// Run it through deploy/boxlite/deploy.sh, which builds the bundles and runs this inside a
// Linux container (the SDK's native module has no Windows build). Needs BOXLITE_API_KEY in
// the environment and /deploy/app.tgz + /deploy/data.tgz.
// Never prints the key.
//   node deploy.mjs [--fresh]   --fresh deletes an existing demo box first (new URL)
import { SocketAddress } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ApiKeyCredential, BoxliteRestOptions, JsBoxlite } from "@boxlite-ai/boxlite";
import { withRestrictedOutbound } from "./lifecycle.mjs";

const NAME = "agent-black-box-demo";
const PORT = 8080;
const key = (process.env.BOXLITE_API_KEY ?? "").trim();
if (!key) throw new Error("BOXLITE_API_KEY is not set");

const rt = JsBoxlite.rest(new BoxliteRestOptions({ url: "https://api.boxlite.ai", credential: new ApiKeyCredential(key) }));

try {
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
  // Installs need the internet; at the end outbound is limited to BoxLite itself (its tunnels
  // connect out from the box), so an agent using the hosted shell cannot reach anything else.

  const GATEWAY_PORT = 8081;
  const VIEWER_PORT = 8082;
  const secretOf = (out) => out.replace(/bbt_[A-Za-z0-9_-]+/g, "bbt_***").replace(/\/(mcp|view)-[0-9a-f]{16,}/g, "/***");

  async function sh(cmd, timeoutSecs = 300) {
    const r = await box.execSync("sh", ["-c", cmd], null, null, timeoutSecs);
    const out = `${r.stdout}${r.stderr}`.trim();
    console.log(`\n$ ${cmd.split("\n")[0].slice(0, 100)}\n[exit ${r.exitCode}] ${secretOf(out).slice(-1200)}`);
    if (r.exitCode !== 0) throw new Error(`command failed: ${cmd.split("\n")[0].slice(0, 100)}`);
    return r.stdout.trim();
  }

  const { ui, gw, vw } = await withRestrictedOutbound(box, async () => {
    await sh("uname -m; node -v; npm -v; git --version; command -v curl");
    const installed = await sh("[ -f /app/start.sh ] && echo yes || echo no");
    if (installed.endsWith("yes")) {
      console.log("\nAlready installed in this box (use --fresh to redeploy); checking it is running.");
    } else {
      await box.copyIn("/deploy/app.tgz", "/workspace/app.tgz");
      await box.copyIn("/deploy/data.tgz", "/workspace/data.tgz");
      await sh(
        "rm -rf /app /data && mkdir -p /app /data && tar --no-same-owner -xzf /workspace/app.tgz -C /app && tar --no-same-owner -xzf /workspace/data.tgz -C /data && ls /data /data/sessions",
      );
      await sh("cd /app && npm ci --omit=dev --ignore-scripts --no-audit --no-fund 2>&1 | tail -3", 300);
    }

    // Signing key. The box must sign with the published data folder's own keypair: without it the
    // gateway would create a second keypair on its first session, and every uploaded session would
    // then fail verification ("signed by someone else"). deploy.sh passes the keypair separately
    // (never inside data.tgz). It is written through exec, because copyIn has produced zero-filled
    // small files, and only when the box does not already hold this exact key. Nothing is printed
    // except fingerprints.
    const sha = (buf) => createHash("sha256").update(buf).digest("hex");
    if (!existsSync("/deploy/signing.key") || !existsSync("/deploy/signing.pub")) {
      throw new Error("deploy.sh must pass the data folder's keypair (signing.key, signing.pub)");
    }
    const signingKey = readFileSync("/deploy/signing.key");
    const signingPub = readFileSync("/deploy/signing.pub");
    const want = { key: sha(signingKey), pub: sha(signingPub) };
    const fingerprints = async () => {
      const r = await box.execSync("sh", ["-c", "sha256sum /data/keys/proxy.ed25519.key /data/keys/proxy.ed25519.pub 2>/dev/null | cut -d' ' -f1"], null, null, 60);
      const [key = "", pub = ""] = r.stdout.trim().split("\n");
      return { key, pub };
    };
    let have = await fingerprints();
    if (have.key !== want.key || have.pub !== want.pub) {
      const write = (b64, file, mode) =>
        `printf '%s' '${b64}' | base64 -d > ${file}.tmp && chmod ${mode} ${file}.tmp && mv ${file}.tmp ${file}`;
      const r = await box.execSync(
        "sh",
        ["-c", ["mkdir -p /data/keys", write(signingKey.toString("base64"), "/data/keys/proxy.ed25519.key", 600), write(signingPub.toString("base64"), "/data/keys/proxy.ed25519.pub", 644), "sync"].join(" && ")],
        null,
        null,
        60,
      );
      if (r.exitCode !== 0) throw new Error("could not write the signing key into the box");
      have = await fingerprints();
      console.log("\nsigning key installed in the box");
    }
    if (have.key !== want.key || have.pub !== want.pub) throw new Error("the signing key in the box does not match the data folder's key");
    console.log(`signing key: box matches the data folder (pub ${want.pub.slice(0, 16)})`);

    // Hosted gateway: remote agents connect over MCP Streamable HTTP, no install. supergateway runs
    // one recording proxy per client session; the URL path is a long random secret (the URL is the
    // access key, so it works in every client, including ones that cannot send headers).
    await sh("[ -d /app/demo/workspace-run ] || cp -r /app/demo/workspace-template /app/demo/workspace-run");
    await sh("command -v supergateway >/dev/null || npm i -g --no-audit --no-fund supergateway@4.4.0 2>&1 | tail -1");
    const secret = randomBytes(24).toString("hex");
    await sh(`[ -f /root/gateway.env ] || { T=$(BLACKBOX_DATA_DIR=/data node /app/cli/dist/index.js token remote-agent | grep -oE 'bbt_[A-Za-z0-9_-]+'); [ -n "$T" ] && printf 'BLACKBOX_TOKEN=%s\\nGATEWAY_PATH=/mcp-%s\\n' "$T" "${secret}" > /root/gateway.env && chmod 600 /root/gateway.env; }; grep -c . /root/gateway.env`, 60);
    // The viewer: blackbox mcp (show_black_box opens the Black Box inside the chat as an MCP App,
    // plus the investigation tools), on its own port and secret path.
    const viewerSecret = randomBytes(24).toString("hex");
    await sh(`grep -q VIEWER_PATH /root/gateway.env || printf 'VIEWER_PATH=/view-%s\\n' "${viewerSecret}" >> /root/gateway.env; grep -c . /root/gateway.env`);
    await sh(`cat > /app/viewer.sh <<'EOS'
    set -a; . /root/gateway.env; set +a
    export BLACKBOX_DATA_DIR=/data ANCHOR_REPO_DIR=/data/anchor-repo
    cd /app
    exec supergateway --stdio "node /app/cli/dist/index.js mcp" \\
      --outputTransport streamableHttp --stateful --sessionTimeout 900000 \\
      --port ${VIEWER_PORT} --streamableHttpPath "$VIEWER_PATH" --healthEndpoint /healthz
    EOS
    cat > /app/gateway.sh <<'EOS'
    set -a; . /root/gateway.env; set +a
    export BLACKBOX_DATA_DIR=/data ANCHOR_REPO_DIR=/data/anchor-repo
    cd /app/demo
    exec supergateway --stdio "node /app/cli/dist/index.js proxy --config /app/demo/servers.hosted.json" \\
      --outputTransport streamableHttp --stateful --sessionTimeout 900000 \\
      --port ${GATEWAY_PORT} --streamableHttpPath "$GATEWAY_PATH" --healthEndpoint /healthz
    EOS
    cat > /app/start.sh.tmp <<'EOS'
    git config --global --add safe.directory '*'
    setsid nohup sh /app/gateway.sh >> /root/gateway.log 2>&1 < /dev/null &
    setsid nohup sh /app/viewer.sh >> /root/viewer.log 2>&1 < /dev/null &
    cd /app
    export BLACKBOX_DATA_DIR=/data ANCHOR_REPO_DIR=/data/anchor-repo
    exec node cli/dist/index.js ui --hosted --port ${PORT} >> /tmp/ui.log 2>&1
    EOS
    mv /app/start.sh.tmp /app/start.sh`);
    // PID 1 starts all three from start.sh; on a box that was already running, start any that is down.
    for (const [name, port] of [["gateway", GATEWAY_PORT], ["viewer", VIEWER_PORT]]) {
      await sh(`curl -fsS http://127.0.0.1:${port}/healthz >/dev/null 2>&1 || setsid nohup sh /app/${name}.sh >> /root/${name}.log 2>&1 < /dev/null & sleep 2; for i in $(seq 1 30); do curl -fsS http://127.0.0.1:${port}/healthz >/dev/null && echo ${name} ok && exit 0; sleep 1; done; tail -20 /root/${name}.log; exit 1`, 90);
    }
    await sh(`for i in $(seq 1 30); do curl -fsS http://127.0.0.1:${PORT}/api/info && exit 0; sleep 1; done; cat /tmp/ui.log; exit 1`, 120);

    const ui = await box.network.tunnel(new SocketAddress({ address: "127.0.0.1", port: PORT, family: "ipv4" }), { isPublic: true });
    const gw = await box.network.tunnel(new SocketAddress({ address: "127.0.0.1", port: GATEWAY_PORT, family: "ipv4" }), { isPublic: true });
    const path = await sh("grep GATEWAY_PATH /root/gateway.env | cut -d= -f2");
    writeFileSync("/deploy/gateway-url.txt", gw.uri() + path + "\n");
    const vw = await box.network.tunnel(new SocketAddress({ address: "127.0.0.1", port: VIEWER_PORT, family: "ipv4" }), { isPublic: true });
    writeFileSync("/deploy/viewer-url.txt", vw.uri() + (await sh("grep VIEWER_PATH /root/gateway.env | cut -d= -f2")) + "\n");
    return { ui, gw, vw };
  });

  console.log("\nUI (public, read-only):", ui.uri());
  console.log("GATEWAY:", gw.uri() + "/mcp-***  (the full secret URL is saved locally, never printed)");
  console.log("VIEWER:", vw.uri() + "/view-***  (show_black_box in the chat; saved locally, never printed)");
  const info = await rt.getInfo(NAME);
  console.log("BOX", JSON.stringify({ id: info?.id, status: info?.state?.status, autoStop: info?.autoStop, autoDelete: info?.autoDelete, outbound: info?.network?.outbound }));
} finally {
  await rt.close?.();
}
