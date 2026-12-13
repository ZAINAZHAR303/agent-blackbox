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
:root { color-scheme: light dark;
  --bg: light-dark(#f4f1e9, #151513); --sheet: light-dark(#fbfaf6, #1c1c19);
  --rule: light-dark(#ddd7c8, #2e2d29); --rule-2: light-dark(#c3bba7, #46443e);
  --text: light-dark(#1d1c19, #eceae3); --muted: light-dark(#85806f, #87837a); --ink-2: light-dark(#4f4c45, #bdb9ae);
  --ok: light-dark(#2d6a40, #82c497); --bad: light-dark(#cf4a12, #ff7438); --bad-tint: light-dark(#f8e4d8, #3a2116);
  --warn: light-dark(#8a5a00, #e2b45a);
  --serif: "Iowan Old Style", "Palatino Linotype", Palatino, Charter, Georgia, serif;
  --mono: "Cascadia Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace; }
[data-theme="light"] { color-scheme: light; } [data-theme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 16px 18px; background: var(--bg); color: var(--text);
  font: 14px/1.5 var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif); font-variant-numeric: tabular-nums; }
.head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-bottom: 10px; border-bottom: 1px solid var(--text); }
.brand { font: 600 16px/1 var(--serif); display: inline-flex; align-items: center; gap: 8px; }
.mark { width: 12px; height: 12px; background: var(--bad); box-shadow: inset 0 -4px 0 rgba(0,0,0,.22); display: inline-block; }
.sid, code, pre { font-family: var(--mono); } .sid { color: var(--muted); font-size: 12px; }
.facts { color: var(--muted); font-size: 12px; margin: 8px 0 4px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); border-bottom: 1px solid var(--rule); margin-bottom: 14px; }
.card { padding: 12px 14px 12px 0; border-right: 1px solid var(--rule); margin-right: 14px; }
.card:last-child { border-right: 0; margin-right: 0; }
.card .k { font: 500 10.5px/1 var(--mono); letter-spacing: .12em; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; }
.card .v { display: inline-block; font: 700 12px/1 var(--mono); letter-spacing: .16em; text-transform: uppercase;
  padding: 5px 8px 4px; border: 2px solid currentColor; border-radius: 2px; margin-bottom: 6px; color: var(--ink-2); }
.card .s { font-size: 12.5px; color: var(--ink-2); }
.ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); }
.card .v.ok { color: var(--ok); } .card .v.bad { color: var(--bad); background: var(--bad-tint); } .card .v.warn { color: var(--warn); }
button { font-family: inherit; font-size: 12px; font-weight: 500; line-height: 1; margin-top: 8px; padding: 6px 10px; border-radius: 2px; cursor: pointer;
  border: 1px solid var(--rule-2); background: var(--sheet); color: var(--text); }
button:hover:not(:disabled) { border-color: var(--text); }
button:disabled { opacity: .55; cursor: default; }
h2 { font: 600 15px/1.3 var(--serif); margin: 16px 0 8px; }
.step { display: grid; grid-template-columns: 40px 1fr; border-bottom: 1px solid var(--rule); border-left: 3px solid transparent; padding: 9px 0; }
.step:first-of-type { border-top: 1px solid var(--text); }
.step.harm { border-left-color: var(--bad); background: linear-gradient(90deg, var(--bad-tint), transparent 60%); }
.step.blocked { border-left-color: var(--warn); }
.row { display: flex; gap: 4px 12px; align-items: baseline; flex-wrap: wrap; grid-column: 2; }
.seq { grid-row: 1; grid-column: 1; padding-left: 8px; font: 600 12px var(--mono); color: var(--muted); }
.step.harm .seq { color: var(--bad); }
.tool { font: 600 13px var(--mono); }
.chip { font: 500 11px var(--mono); color: var(--muted); }
.chip.ok { color: var(--ok); } .chip.bad { color: var(--bad); font-weight: 600; } .chip.warn { color: var(--warn); font-weight: 600; }
.step > pre, .step > .flag, .step > details { grid-column: 2; }
pre { margin: 6px 0 0; padding: 6px 10px; background: var(--sheet); border: 1px solid var(--rule); border-radius: 2px;
  white-space: pre-wrap; word-break: break-word; font-size: 12px; }
.step.harm pre { border-color: var(--bad); }
.flag { font-size: 12.5px; margin-top: 6px; }
details { margin-top: 4px; font-size: 12px; } summary { cursor: pointer; color: var(--muted); }
details pre { border: 0; border-left: 2px solid var(--rule-2); background: none; }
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
      h("div", { class: "v " + (good ? "ok" : "bad") }, good ? "Verified" : "Tampered"),
      h("div", { class: "s" }, v.records_checked + " signed records · anchor " + v.anchor.replace("_", " ")),
      v.issues.slice(0, 3).map(function (i) { return h("div", { class: "s bad" }, (i.seq !== null ? "#" + i.seq + " " : "") + i.kind + ": " + i.detail); }),
      h("button", { onclick: reverify, disabled: verifyBusy }, verifyBusy ? "Checking…" : "Verify again"));
  }
  function replayCard() {
    var r = data.replay;
    var cls = !r ? "" : r.verdict === "reproduced" ? "ok" : "bad";
    var big = !r ? "Not replayed" : r.verdict === "reproduced" ? "Reproduced" : r.verdict;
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
    var big = untrusted ? "Untrusted" : harmful ? "Incident" : blocked ? "Guarded" : "Clean";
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
      h("span", { class: "seq" }, "#" + step.seq),
      h("div", { class: "row" },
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
      h("div", { class: "head" }, h("span", { class: "brand" }, h("i", { class: "mark" }), "Agent Black Box"), h("span", { class: "sid" }, t.session_id)),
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
