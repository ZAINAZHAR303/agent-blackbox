/**
 * The in-chat Black Box view: an MCP App (io.modelcontextprotocol/ui, spec 2026-01-26).
 * One self-contained HTML document (inline CSS + JS, no network: it works under the
 * default MCP Apps CSP). It talks to the host over postMessage JSON-RPC:
 *   view -> host  ui/initialize, ui/notifications/initialized, ui/notifications/size-changed,
 *                 tools/call (verify_session, replay_session)
 *   host -> view  ui/notifications/tool-result (the show_black_box result: structuredContent),
 *                 ui/notifications/host-context-changed, ui/resource-teardown
 * Recorded content is only ever inserted as text (textContent), never as HTML.
 */

export const VIEW_URI = "ui://agent-black-box/flight-record.html";
export const VIEW_MIME = "text/html;profile=mcp-app";

const CSS = String.raw`
:root { color-scheme: light dark; --bg: light-dark(#ffffff, #14161a); --card: light-dark(#f6f7f9, #1d2026);
  --line: light-dark(#e3e6ea, #2c3038); --text: light-dark(#14161a, #e8eaed); --muted: light-dark(#5d6470, #9aa1ad);
  --ok: #1f9d55; --bad: #e5484d; --warn: #d9822b; --accent: #ff7a1a;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
[data-theme="light"] { color-scheme: light; } [data-theme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 14px; background: var(--bg); color: var(--text);
  font: 14px/1.45 var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif); }
.head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.brand { font-weight: 700; } .brand b { color: var(--accent); }
.sid, code, pre { font-family: var(--mono); } .sid { color: var(--muted); font-size: 12px; }
.facts { color: var(--muted); font-size: 12px; margin: 4px 0 12px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; margin-bottom: 14px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
.card .k { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
.card .v { font-size: 17px; font-weight: 700; margin: 2px 0; }
.card .s { font-size: 12px; color: var(--muted); }
.ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); }
.card.bad { border-color: var(--bad); } .card.ok { border-color: var(--ok); }
button { font: inherit; font-size: 12px; margin-top: 6px; padding: 4px 10px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--line); background: var(--bg); color: var(--text); }
button:disabled { opacity: .6; cursor: default; }
h2 { font-size: 13px; margin: 14px 0 6px; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
.step { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; margin-bottom: 6px; }
.step.harm { border-color: var(--bad); } .step.blocked { border-color: var(--warn); }
.row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.seq { font-family: var(--mono); font-size: 12px; color: var(--muted); min-width: 28px; }
.tool { font-weight: 600; }
.chip { font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
.chip.ok { color: var(--ok); border-color: var(--ok); } .chip.bad { color: var(--bad); border-color: var(--bad); }
.chip.warn { color: var(--warn); border-color: var(--warn); }
pre { margin: 6px 0 0; padding: 6px 8px; background: var(--card); border-radius: 7px; white-space: pre-wrap;
  word-break: break-word; font-size: 12px; }
.flag { font-size: 12px; margin-top: 5px; } details { margin-top: 4px; font-size: 12px; } summary { cursor: pointer; color: var(--muted); }
.rule { font-size: 13px; margin-bottom: 4px; } .empty { color: var(--muted); padding: 20px 0; }
`;

const JS = String.raw`
(function () {
  var nextId = 1, pending = {}, data = null;
  function send(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params) {
    var id = nextId++;
    send({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) { pending[id] = { resolve: resolve, reject: reject }; });
  }
  function notify(method, params) { send({ jsonrpc: "2.0", method: method, params: params || {} }); }

  window.addEventListener("message", function (ev) {
    var m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && !m.method) {                       // a response to one of our requests
      var p = pending[m.id]; if (!p) return; delete pending[m.id];
      if (m.error) p.reject(new Error(m.error.message || "request failed")); else p.resolve(m.result);
      return;
    }
    if (m.method === "ui/notifications/tool-result") { onResult(m.params || {}); return; }
    if (m.method === "ui/notifications/host-context-changed") { applyContext(m.params || {}); return; }
    if (m.method === "ui/resource-teardown") { send({ jsonrpc: "2.0", id: m.id, result: {} }); return; }
  });

  function applyContext(ctx) {
    if (ctx.theme === "light" || ctx.theme === "dark") document.documentElement.setAttribute("data-theme", ctx.theme);
    var vars = ctx.styles && ctx.styles.variables;
    if (vars) Object.keys(vars).forEach(function (k) { if (/^--[a-z0-9-]+$/i.test(k)) document.documentElement.style.setProperty(k, String(vars[k])); });
  }

  // ---- tiny DOM helper: recorded content becomes text nodes, never markup ----
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "class") el.className = attrs[k];
      else if (k === "onclick") el.addEventListener("click", attrs[k]);
      else if (k === "disabled") el.disabled = !!attrs[k];
      else el.setAttribute(k, attrs[k]);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === "object" && c.nodeType ? c : document.createTextNode(String(c)));
  }
  function time(ts) { try { return new Date(ts).toLocaleTimeString(); } catch (e) { return ts; } }
  function dur(ms) { return ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : ms + " ms"; }
  function argsText(step) {
    if (typeof step.args.cmd === "string") return "$ " + step.args.cmd;
    return JSON.stringify(step.args, null, 2);
  }

  var verifyBusy = false, replayBusy = false;
  function verifyCard() {
    var v = data.verify, good = v.verdict === "VERIFIED";
    return h("div", { class: "card " + (good ? "ok" : "bad") },
      h("div", { class: "k" }, "Prove · integrity"),
      h("div", { class: "v " + (good ? "ok" : "bad") }, good ? "✓ VERIFIED" : "✗ TAMPERED"),
      h("div", { class: "s" }, v.records_checked + " signed records · anchor " + v.anchor.replace("_", " ")),
      v.issues.slice(0, 3).map(function (i) { return h("div", { class: "s bad" }, (i.seq !== null ? "#" + i.seq + " " : "") + i.kind + ": " + i.detail); }),
      h("button", { onclick: reverify, disabled: verifyBusy }, verifyBusy ? "Checking…" : "Verify again"));
  }
  function replayCard() {
    var r = data.replay;
    var cls = !r ? "" : r.verdict === "reproduced" ? "ok" : "bad";
    var big = !r ? "Not replayed" : r.verdict === "reproduced" ? "✓ REPRODUCED" : r.verdict.toUpperCase();
    var matched = r ? r.steps.filter(function (s) { return s.outcome === "match"; }).length : 0;
    var cassette = r ? r.steps.filter(function (s) { return s.outcome === "served_from_cassette"; }).length : 0;
    return h("div", { class: "card " + cls },
      h("div", { class: "k" }, "Reproduce · sandbox"),
      h("div", { class: "v " + cls }, big),
      h("div", { class: "s" }, r ? matched + " matched · " + cassette + " from recording · " + r.runtime : "Re-run it in a fresh sandbox"),
      r && r.error ? h("div", { class: "s bad" }, r.error) : null,
      h("button", { onclick: replay, disabled: replayBusy }, replayBusy ? "Replaying… (up to a minute)" : r ? "Replay again" : "Replay in sandbox"));
  }
  function reviewCard() {
    var untrusted = data.verify.verdict !== "VERIFIED";
    var harmful = data.harmful.length > 0;
    var blocked = data.timeline.steps.filter(function (s) { return s.result && s.result.status === "blocked"; }).length;
    var cls = untrusted ? "bad" : harmful ? "bad" : "ok";
    var big = untrusted ? "UNTRUSTED" : harmful ? "! INCIDENT" : blocked ? "✓ GUARDED" : "✓ CLEAN";
    return h("div", { class: "card " + cls },
      h("div", { class: "k" }, "Guard · review"),
      h("div", { class: "v " + cls }, big),
      h("div", { class: "s" }, untrusted ? "The log fails verification: do not trust it"
        : harmful ? data.harmful.length + " harmful step(s): " + data.harmful.map(function (s) { return "#" + s; }).join(", ")
        : blocked ? blocked + " call(s) stopped by a guard rule" : "No destructive step ran outside ./tmp"),
      data.contradictions.map(function (c) { return h("div", { class: "s bad" }, "Agent's report at #" + c.claim_seq + " is contradicted by the record"); }));
  }

  function stepView(step) {
    var harmful = data.harmful.indexOf(step.seq) >= 0;
    var claim = data.contradictions.filter(function (c) { return c.claim_seq === step.seq; })[0];
    var blocked = step.result && step.result.status === "blocked";
    var rs = data.replay && data.replay.steps.filter(function (s) { return s.intent_seq === step.seq; })[0];
    var g = step.guard.decision;
    return h("div", { class: "step" + (harmful ? " harm" : blocked ? " blocked" : "") },
      h("div", { class: "row" },
        h("span", { class: "seq" }, "#" + step.seq),
        h("span", { class: "tool" }, step.server + "." + step.tool),
        h("span", { class: "chip" }, time(step.ts)),
        h("span", { class: "chip " + (g === "allow" ? "" : g === "deny" ? "bad" : "warn") }, "guard: " + g.replace("_", " ")),
        step.approval ? h("span", { class: "chip " + (step.approval.decision === "approved" ? "ok" : "bad") }, step.approval.decision + " by " + step.approval.decided_by) : null,
        step.result ? h("span", { class: "chip " + (step.result.status === "ok" ? "ok" : step.result.status === "blocked" ? "warn" : "bad") },
          step.result.status + " · " + dur(step.result.duration_ms)) : h("span", { class: "chip warn" }, "no result (crash or still running)"),
        rs ? h("span", { class: "chip " + (rs.outcome === "match" ? "ok" : rs.outcome === "diverged" ? "bad" : "") }, "replay: " + rs.outcome.replace(/_/g, " ")) : null),
      h("pre", {}, argsText(step)),
      harmful ? h("div", { class: "flag bad" }, "Harmful: a destructive command outside ./tmp, and it ran.") : null,
      claim ? h("div", { class: "flag bad" }, "Claim contradicted: the agent reported this as harmless, but " +
        claim.contradicted_by.map(function (s) { return "#" + s; }).join(", ") + (claim.contradicted_by.length === 1 ? " shows" : " show") + " otherwise.") : null,
      blocked ? h("div", { class: "flag warn" }, "Not executed: Black Box stopped this call.") : null,
      step.result && step.result.preview ? h("details", {}, h("summary", {}, "Result"), h("pre", {}, step.result.preview)) : null);
  }

  function render() {
    var root = document.getElementById("app");
    root.textContent = "";
    if (!data) { add(root, h("div", { class: "empty" }, "Waiting for the Black Box record…")); return; }
    var t = data.timeline;
    add(root, [
      h("div", { class: "head" }, h("span", { class: "brand" }, h("b", {}, "■ "), "Agent Black Box"), h("span", { class: "sid" }, t.session_id)),
      h("div", { class: "facts" }, "agent " + t.agent_id + (t.client ? " via " + t.client.name : "") + " · " + t.steps.length + " tool calls · " +
        t.record_count + " signed records · started " + new Date(t.started_at).toLocaleString() + (t.ended_at ? "" : " · still recording")),
      h("div", { class: "cards" }, verifyCard(), replayCard(), reviewCard()),
      data.rules.length ? [h("h2", {}, "Guard rules from this session"), data.rules.map(function (r) {
        return h("div", { class: "rule" }, h("span", { class: "chip " + (r.status === "approved" ? "ok" : "warn") }, r.status), " ", h("b", {}, r.id),
          " · " + r.action.replace("_", " ") + (r.approved_by ? " · approved by " + r.approved_by : "") + (r.description ? " — " + r.description : ""));
      })] : null,
      h("h2", {}, "Timeline: every tool call"),
      t.steps.length ? t.steps.map(stepView) : h("div", { class: "empty" }, "No tool calls in this session yet."),
    ]);
  }

  function parseToolJson(result) {
    var text = result && result.content && result.content[0] && result.content[0].text;
    if (result && result.isError) throw new Error(text || "tool failed");
    return JSON.parse(text);
  }
  function reverify() {
    verifyBusy = true; render();
    request("tools/call", { name: "verify_session", arguments: { session_id: data.timeline.session_id } }).then(function (res) {
      var r = parseToolJson(res);
      data.verify = { verdict: r.verdict, records_checked: r.records_checked, anchor: (r.anchor && r.anchor.status) || "not_configured",
        issues: (r.issues || []).map(function (i) { return { seq: i.seq, kind: i.kind, detail: i.detail }; }) };
    }).catch(function (e) { data.verify.issues = [{ seq: null, kind: "error", detail: e.message }]; })
      .then(function () { verifyBusy = false; render(); });
  }
  function replay() {
    replayBusy = true; render();
    request("tools/call", { name: "replay_session", arguments: { session_id: data.timeline.session_id } }).then(function (res) {
      var r = parseToolJson(res);
      data.replay = { replay_id: r.replay_id, runtime: r.runtime, finished_at: r.finished_at, verdict: r.verdict,
        snapshot_verified: r.snapshot_verified, error: r.error, steps: (r.steps || []).map(function (s) { return { intent_seq: s.intent_seq, outcome: s.outcome }; }) };
    }).catch(function (e) {
      data.replay = { replay_id: "", runtime: "", finished_at: "", verdict: "failed", snapshot_verified: false, error: e.message, steps: [] };
    }).then(function () { replayBusy = false; render(); });
  }

  function onResult(result) {
    if (result.isError) { data = null; var root = document.getElementById("app"); root.textContent = "";
      add(root, h("div", { class: "empty bad" }, (result.content && result.content[0] && result.content[0].text) || "Black Box error")); return; }
    if (result.structuredContent && result.structuredContent.timeline) { data = result.structuredContent; render(); }
  }

  if (typeof ResizeObserver === "function") {
    new ResizeObserver(function () {
      notify("ui/notifications/size-changed", { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
    }).observe(document.body);
  }
  render();
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "agent-black-box-view", version: "0.1.0" },
    appCapabilities: { availableDisplayModes: ["inline"] },
  }).then(function (res) {
    if (res && res.hostContext) applyContext(res.hostContext);
    notify("ui/notifications/initialized", {});
  }).catch(function () { notify("ui/notifications/initialized", {}); });
})();
`;

export const VIEW_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Black Box</title>
<style>${CSS}</style>
</head>
<body>
<div id="app"></div>
<script>${JS}</script>
</body>
</html>
`;
