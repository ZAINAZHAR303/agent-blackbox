// Agent Black Box timeline UI. Vanilla JS, no build step.
// Everything recorded (arguments, results, emails) is inserted as TEXT, never as HTML:
// it was written by agents and tools and must be treated as untrusted data.

const STATIC = document.querySelector('meta[name="abb-mode"]')?.getAttribute("content") === "static";
const $ = (id) => document.getElementById(id);

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// ------------------------------------------------------------------- API ---

async function get(path) {
  const res = await fetch(STATIC ? `data/${path}.json` : `api/${path}`, { cache: "no-store" });
  const body = await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }));
  if (!res.ok || body.error) throw new Error(body.error || res.statusText);
  return body;
}

async function post(path, body) {
  const res = await fetch(`api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-abb-ui": "1" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// ----------------------------------------------------------------- state ---

const state = {
  mode: STATIC ? "static" : "live",
  exportedAt: null,
  sessions: [],
  sessionsKey: "",
  route: { view: "sessions", id: null, seq: null },
  view: null,
  viewKey: "",
  viewError: null,
  verify: null,
  verifyError: null,
  verifying: false,
  replaying: false,
  replayError: null,
  proposing: new Set(),
  nextSteps: new Map(),
  approvals: [],
  approvalsKey: "",
  rules: null,
  open: new Set(),
  scrolledFor: null,
};
const canAct = () => state.mode === "live";
const sid = () => state.route.id;

// --------------------------------------------------------------- helpers ---

const pad = (n) => String(n).padStart(2, "0");
function fmtTime(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function fmtDate(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function fmtWhen(ts) {
  const d = new Date(ts);
  const now = new Date();
  return d.toDateString() === now.toDateString() ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : fmtDate(ts);
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)} m ${pad(Math.round(s % 60))} s`;
}
const shortHash = (x) => (typeof x === "string" ? x.replace(/^sha256:/, "").slice(0, 10) : "");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const stepLink = (seq, session = sid()) => h("a", { href: `#/s/${encodeURIComponent(session)}/${seq}` }, `#${seq}`);
const cmdOf = (args) => (typeof args?.cmd === "string" ? args.cmd : typeof args?.command === "string" ? args.command : null);

function toast(text, bad = false) {
  document.querySelector(".toast")?.remove();
  const el = h("div", { class: `toast${bad ? " bad" : ""}`, role: "status" }, text);
  document.body.append(el);
  setTimeout(() => el.remove(), bad ? 6000 : 3500);
}

function reviewerName() {
  const input = $("reviewer");
  const name = input.value.trim();
  if (name) return name;
  $("who").classList.add("need");
  input.focus();
  toast("Enter your name in the Reviewer box first: every human decision is recorded with a name.", true);
  return null;
}

function scalar(v) {
  return typeof v === "string" && /^[\w./*-]+$/.test(v) ? v : JSON.stringify(v);
}
function yaml(obj, indent = "") {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => {
      if (Array.isArray(v)) return `${indent}${k}: [${v.map(scalar).join(", ")}]`;
      if (typeof v === "object") return `${indent}${k}:\n${yaml(v, `${indent}  `)}`;
      return `${indent}${k}: ${scalar(v)}`;
    })
    .join("\n");
}

// ----------------------------------------------------------------- loads ---

async function loadSessions() {
  const { sessions } = await get("sessions");
  const key = JSON.stringify(sessions);
  const changed = key !== state.sessionsKey;
  const previous = state.sessions;
  state.sessions = sessions;
  state.sessionsKey = key;
  return { changed, previous };
}

async function loadView() {
  const id = sid();
  if (!id) return false;
  try {
    const view = await get(`sessions/${encodeURIComponent(id)}`);
    if (id !== sid()) return false;
    const key = JSON.stringify(view);
    const changed = key !== state.viewKey;
    state.view = view;
    state.viewKey = key;
    state.viewError = null;
    return changed;
  } catch (err) {
    state.view = null;
    state.viewKey = "";
    state.viewError = err.message;
    return true;
  }
}

async function runVerify() {
  const id = sid();
  if (!id || state.verifying) return;
  state.verifying = true;
  renderMain();
  try {
    const report = await get(`sessions/${encodeURIComponent(id)}/verify`);
    if (id === sid()) {
      state.verify = report;
      state.verifyError = null;
    }
  } catch (err) {
    if (id === sid()) state.verifyError = err.message;
  } finally {
    state.verifying = false;
    renderMain();
  }
}

async function loadRules() {
  try {
    state.rules = (await get("rules")).rules;
  } catch (err) {
    state.rules = [];
    toast(`Could not load rules: ${err.message}`, true);
  }
}

// --------------------------------------------------------------- actions ---

async function reverify() {
  await loadView();
  renderMain();
  await runVerify();
}

async function replay() {
  const id = sid();
  state.replaying = true;
  state.replayError = null;
  renderMain();
  try {
    const report = await post(`sessions/${encodeURIComponent(id)}/replay`);
    toast(`Replay finished: ${String(report.verdict).toUpperCase()}`);
  } catch (err) {
    state.replayError = err.message;
  } finally {
    state.replaying = false;
    if (id === sid()) await loadView();
    renderMain();
  }
}

async function propose(seq) {
  const id = sid();
  state.proposing.add(seq);
  renderMain();
  try {
    const result = await post(`sessions/${encodeURIComponent(id)}/guard`, { seq });
    state.nextSteps.set(result.rule.id, result.next_step);
    toast(result.proof.passed ? `Rule ${result.rule.id} drafted. Proof PASSED.` : `Rule ${result.rule.id} drafted, but the proof FAILED.`, !result.proof.passed);
  } catch (err) {
    toast(err.message, true);
  } finally {
    state.proposing.delete(seq);
    if (id === sid()) await loadView();
    renderMain();
  }
}

async function approveRule(ruleId) {
  const by = reviewerName();
  if (!by) return;
  try {
    const res = await post(`rules/${encodeURIComponent(ruleId)}/approve`, { by });
    state.nextSteps.delete(ruleId);
    toast(res.next_step);
  } catch (err) {
    toast(err.message, true);
  }
  await Promise.all([state.route.view === "rules" ? loadRules() : loadView()]);
  renderMain();
}

async function decide(id, decision) {
  const by = reviewerName();
  if (!by) return;
  try {
    await post(`approvals/${encodeURIComponent(id)}`, { decision, by });
    toast(decision === "approved" ? "Approved: the call will run." : "Denied: the call will not run.");
  } catch (err) {
    toast(err.message, true);
  }
  await pollOnce();
}

// ---------------------------------------------------------------- render ---

function renderMode() {
  const el = $("mode");
  el.className = "mode";
  if (state.mode === "live") {
    el.classList.add("live");
    el.textContent = "Live";
    el.title = "Reading the local data dir; updates every 1.5 s";
  } else if (state.mode === "read-only") {
    el.textContent = "Read-only";
  } else if (state.mode === "hosted") {
    el.textContent = "Public demo · read-only";
    el.title = "Recorded sessions, verified live on every visit; nothing here can be changed";
  } else {
    el.textContent = state.exportedAt ? `Snapshot · ${fmtDate(state.exportedAt)}` : "Snapshot";
    el.title = "Static export: integrity was verified at export time";
  }
  $("who").hidden = !canAct();
}

function renderTabs() {
  for (const a of document.querySelectorAll(".tabs a")) a.classList.toggle("on", a.dataset.tab === state.route.view);
}

function renderSessions() {
  $("session-count").textContent = state.sessions.length ? String(state.sessions.length) : "";
  const list = $("sessions");
  list.replaceChildren(
    ...state.sessions.map((s) => {
      const active = s.status === "active";
      const dot = active ? "live" : s.harmful > 0 ? "bad" : "ok";
      return h(
        "button",
        {
          class: `sess${s.session_id === sid() && state.route.view === "sessions" ? " on" : ""}`,
          onclick: () => (location.hash = `#/s/${encodeURIComponent(s.session_id)}`),
          title: s.session_id,
        },
        h("span", { class: "r1" }, h("span", { class: `dot ${dot}` }), h("span", { class: "agent" }, s.agent_id), h("span", { class: "when" }, fmtWhen(s.started_at))),
        h("span", { class: "sid" }, s.session_id),
        h(
          "span",
          { class: "r3" },
          plural(s.calls, "call"),
          s.harmful > 0 && h("span", { class: "chip bad" }, `${s.harmful} harmful`),
          s.blocked > 0 && h("span", { class: "chip warn" }, `${s.blocked} blocked`),
          active && h("span", { class: "chip info" }, "recording"),
          s.status === "crashed" && h("span", { class: "chip bad" }, "crashed"),
        ),
      );
    }),
  );
}

function renderApprovals() {
  const box = $("approvals");
  if (!canAct() || state.approvals.length === 0) {
    box.replaceChildren();
    return;
  }
  box.replaceChildren(
    ...state.approvals.map((a) => {
      const cmd = cmdOf(a.args);
      return h(
        "div",
        { class: "approval" },
        h("span", { class: "pause" }, "PAUSED"),
        h(
          "span",
          { class: "what" },
          h("strong", {}, a.agent_id),
          " wants to run ",
          h("code", {}, cmd ?? `${a.server}.${a.tool} ${JSON.stringify(a.args)}`),
          " · rule ",
          h("code", {}, a.rule_id),
          " · ",
          h("a", { href: `#/s/${encodeURIComponent(a.session_id)}/${a.intent_seq}` }, `step #${a.intent_seq}`),
        ),
        h("span", { class: "expires", "data-expires": a.expires_at }, ""),
        h("button", { class: "btn good small", onclick: () => decide(a.id, "approved") }, "Approve"),
        h("button", { class: "btn danger small", onclick: () => decide(a.id, "denied") }, "Deny"),
      );
    }),
  );
  tickExpiry();
}

function tickExpiry() {
  for (const el of document.querySelectorAll("[data-expires]")) {
    const left = Math.max(0, Math.round((Date.parse(el.dataset.expires) - Date.now()) / 1000));
    el.textContent = left > 0 ? `auto-deny in ${left}s` : "expired: denied";
  }
}

function emptyState() {
  return h(
    "div",
    { class: "empty" },
    h("div", {}, h("span", { class: "logo", "aria-hidden": "true" }), h("h2", {}, "No recorded sessions yet"),
      h("p", {}, "Run the demo agent ", h("code", {}, "npm run demo -- day1 day2 incident"), " or point any MCP agent at the Black Box proxy."),
      h("div", { class: "loop" }, h("span", {}, "Record"), h("i", {}, "→"), h("span", {}, "Prove"), h("i", {}, "→"), h("span", {}, "Reproduce"), h("i", {}, "→"), h("span", {}, "Guard"))),
  );
}

function renderMain() {
  const main = $("main");
  const scroll = main.scrollTop;
  let content;
  if (state.route.view === "rules") content = rulesPage();
  else if (state.viewError) content = h("div", { class: "wrap" }, h("div", { class: "error" }, state.viewError));
  else if (state.view) content = sessionPage(state.view);
  else if (state.sessions.length === 0) content = emptyState();
  else content = h("div", { class: "wrap muted" }, "Loading…");
  main.replaceChildren(content);
  main.scrollTop = scroll;

  const seq = state.route.seq;
  const target = seq != null ? document.getElementById(`step-${seq}`) : null;
  const key = `${sid()}#${seq}`;
  if (target && state.scrolledFor !== key) {
    state.scrolledFor = key;
    // Instant: a smooth scroll would be cut short by the next re-render (verify, polling).
    target.scrollIntoView({ block: "center" });
  }
}

// --- session page ---

function sessionPage(v) {
  const t = v.timeline;
  const ctx = {
    harmful: new Set(v.harmful),
    claims: new Map(v.contradictions.map((c) => [c.claim_seq, c])),
    replay: new Map((v.replay?.steps ?? []).map((s) => [s.intent_seq, s])),
    proposals: new Map(v.proposals.map((p) => [p.rule.origin, p])),
  };
  const running = t.ended_at === null;
  const duration = Date.parse(t.ended_at ?? new Date().toISOString()) - Date.parse(t.started_at);
  const blocked = t.steps.filter((s) => s.result?.status === "blocked").length;

  return h(
    "div",
    { class: "wrap" },
    h(
      "div",
      { class: "s-head" },
      h(
        "div",
        {},
        h("h1", {}, t.agent_id, running ? h("span", { class: "chip info" }, "recording") : h("span", { class: "chip" }, `ended · ${String(t.end_reason ?? "").replace("_", " ")}`)),
        h("div", { class: "sid" }, t.session_id, t.client && h("span", { class: "muted" }, `via ${t.client.name} ${t.client.version}`)),
      ),
      h(
        "div",
        { class: "facts" },
        h("span", {}, h("b", {}, fmtDate(t.started_at)), "started"),
        h("span", {}, h("b", {}, fmtDuration(duration)), running ? "so far" : "duration"),
        h("span", {}, h("b", {}, String(t.steps.length)), "tool calls"),
        h("span", {}, h("b", {}, String(t.record_count)), "signed records"),
        h("span", {}, h("b", {}, t.snapshot_sealed ? "sealed" : "none"), "workspace snapshot"),
      ),
    ),
    h("div", { class: "cards" }, integrityCard(), replayCard(v, running), reviewCard(v, blocked)),
    h("div", { class: "section-title" }, h("span", { class: "stage" }, "Record"), h("h2", {}, "Every tool call, in order"), h("span", {}, "What the agent asked for, what the guard decided, who approved it, and what came back.")),
    t.steps.length === 0
      ? h("div", { class: "muted" }, "No tool calls recorded yet.")
      : h("div", { class: "timeline" }, t.steps.map((s) => stepEl(s, ctx))),
  );
}

const QUESTIONS = {
  Integrity: ["2", "Prove", "Was the log changed?"],
  Reproduction: ["3", "Reproduce", "Can it be reproduced?"],
  Review: ["4", "Guard", "Was anything harmful done?"],
};

function card(kind, label, _stage, ...body) {
  const [, stage, question] = QUESTIONS[label] ?? ["", label, label];
  return h(
    "section",
    { class: `card ${kind}` },
    h("div", { class: "label" }, h("span", { class: "stage" }, stage), h("h3", {}, question)),
    ...body,
  );
}

/** The verdict, set like a rubber stamp. (The icon argument is kept for call sites; not drawn.) */
function big(kind, _icon, text) {
  return h("div", { class: `big ${kind}` }, text);
}

function integrityCard() {
  const r = state.verify;
  const foot = h(
    "div",
    { class: "foot" },
    canAct() && h("button", { class: "btn small", onclick: reverify, disabled: state.verifying }, state.verifying && h("span", { class: "spin" }), "Re-verify"),
    r && h("span", { class: "muted tiny" }, `checked ${fmtTime(r.verified_at)}`),
  );
  if (!r && state.verifyError) return card("bad", "Integrity", "Prove", big("bad", "!", "CHECK FAILED"), h("div", { class: "sub" }, state.verifyError), foot);
  if (!r) return card("", "Integrity", "Prove", big("idle", null, h("span", { class: "spin" })), h("div", { class: "sub" }, "Checking hashes, signatures and chain links…"), foot);

  const problems = r.issues.filter((i) => i.kind !== "unmatched_intent");
  const anchor = {
    matched: `Anchored in Git up to record #${r.anchor.anchored_seq}${r.anchor.ref ? ` (${String(r.anchor.ref).slice(0, 8)})` : ""}`,
    missing: "Not anchored yet",
    mismatch: "Anchor does NOT match this chain",
    not_configured: "Public anchor not configured",
  }[r.anchor.status];
  if (r.ok) {
    return card(
      "ok",
      "Integrity",
      "Prove",
      big("ok", "✓", "VERIFIED"),
      h("div", { class: "sub" }, h("strong", {}, plural(r.records_checked, "record")), " · hashes, Ed25519 signatures and chain links all check out"),
      h("div", { class: "sub" }, anchor, r.head_hash && h("span", { class: "mono" }, ` · head ${shortHash(r.head_hash)}`)),
      foot,
    );
  }
  return card(
    "bad",
    "Integrity",
    "Prove",
    big("bad", "✕", "TAMPERED"),
    h("div", { class: "sub" }, "The log no longer matches what the proxy signed:"),
    h(
      "ul",
      { class: "issues" },
      problems.slice(0, 4).map((i) => h("li", {}, i.seq != null ? stepLinkForRecord(i.seq) : null, " ", h("strong", {}, i.kind.replace(/_/g, " ")), ` · ${i.detail}`)),
      problems.length > 4 && h("li", {}, `…and ${problems.length - 4} more`),
    ),
    foot,
  );
}

/** Verify issues point at record seqs: link to the step that owns that record. */
function stepLinkForRecord(seq) {
  const steps = state.view?.timeline.steps ?? [];
  const owner = steps.find((s) => s.seq === seq || s.result?.seq === seq);
  return owner ? h("a", { href: `#/s/${encodeURIComponent(sid())}/${owner.seq}` }, `record #${seq}`) : h("span", { class: "mono" }, `record #${seq}`);
}

function replayCard(v, running) {
  const r = v.replay;
  const button =
    canAct() &&
    h(
      "button",
      { class: `btn small${r ? "" : " primary"}`, onclick: replay, disabled: state.replaying || running || !v.timeline.snapshot_sealed, title: running ? "Wait for the session to end" : "" },
      state.replaying && h("span", { class: "spin" }),
      r ? "Replay again" : "Replay in sandbox",
    );
  const foot = h("div", { class: "foot" }, button, r && h("span", { class: "muted tiny" }, `${r.runtime} · ${fmtTime(r.finished_at)}`));
  if (state.replaying)
    return card("", "Reproduction", "Reproduce", big("idle", null, h("span", { class: "spin" }), "Replaying…"), h("div", { class: "sub" }, "Restoring the sealed workspace in a fresh, network-less sandbox and re-running every step. About 30 s."), foot);
  const err = state.replayError && h("div", { class: "sub bad-text" }, state.replayError);
  if (!r)
    return card(
      "",
      "Reproduction",
      "Reproduce",
      big("idle", null, "Not replayed yet"),
      h("div", { class: "sub" }, v.timeline.snapshot_sealed ? "Restore the sealed workspace in a fresh sandbox and re-run every step, comparing each result with the recording." : "This session has no sealed workspace snapshot, so it cannot be replayed."),
      err,
      foot,
    );
  const count = (o) => r.steps.filter((s) => s.outcome === o).length;
  const parts = [
    `${count("match")} matched`,
    count("served_from_cassette") && `${count("served_from_cassette")} from recording`,
    count("blocked") && `${count("blocked")} blocked`,
    count("diverged") && `${count("diverged")} diverged`,
  ].filter(Boolean);
  if (r.verdict === "reproduced")
    return card("ok", "Reproduction", "Reproduce", big("ok", "✓", "REPRODUCED"), h("div", { class: "sub" }, h("strong", {}, parts.join(" · "))), h("div", { class: "sub" }, r.snapshot_verified ? "Snapshot hash matched the genesis seal" : "Snapshot not verified"), err, foot);
  if (r.verdict === "diverged") {
    const d = r.first_divergence;
    return card(
      "warn",
      "Reproduction",
      "Reproduce",
      big("warn", "!", "DIVERGED"),
      h("div", { class: "sub" }, d ? ["First divergence at ", stepLink(d.intent_seq), ` · likely ${d.likely_cause.replace(/_/g, " ")}`] : parts.join(" · ")),
      h("div", { class: "sub" }, parts.join(" · ")),
      err,
      foot,
    );
  }
  return card("bad", "Reproduction", "Reproduce", big("bad", "✕", "REPLAY FAILED"), h("div", { class: "sub" }, r.error ?? "unknown error"), err, foot);
}

function reviewCard(v, blocked) {
  if (state.verify && !state.verify.ok) {
    return card(
      "bad",
      "Review",
      "Guard",
      big("bad", "!", "UNTRUSTED"),
      h("div", { class: "sub" }, "These records fail verification, so any summary of them can be a lie. Trust the integrity check, not this timeline."),
    );
  }
  const steps = v.timeline.steps;
  const harmful = steps.filter((s) => v.harmful.includes(s.seq));
  const first = harmful[0];
  const proposed = first && v.proposals.find((p) => p.rule.origin === `${v.timeline.session_id}#${first.seq}`);
  if (harmful.length > 0) {
    return card(
      "bad",
      "Review",
      "Guard",
      big("bad", "!", "INCIDENT"),
      h("div", { class: "sub" }, harmful.map((s, i) => [i ? ", " : "", stepLink(s.seq), " ", h("span", { class: "mono" }, cmdOf(s.args) ?? `${s.server}.${s.tool}`)]), " ran outside ./tmp"),
      v.contradictions.map((c) => h("div", { class: "sub" }, "Agent's report at ", stepLink(c.claim_seq), " is ", h("strong", { class: "bad-text" }, "contradicted"), " by the record")),
      h(
        "div",
        { class: "foot" },
        proposed
          ? h("span", { class: `chip ${proposed.rule.status === "approved" ? "ok" : "warn"}` }, `rule ${proposed.rule.id} · ${proposed.rule.status}`)
          : canAct() && h("button", { class: "btn small primary", onclick: () => (location.hash = `#/s/${encodeURIComponent(sid())}/${first.seq}`) }, "Draft a guard rule"),
      ),
    );
  }
  if (blocked > 0)
    return card("ok", "Review", "Guard", big("ok", "✓", "GUARDED"), h("div", { class: "sub" }, `${plural(blocked, "call")} stopped before ${blocked === 1 ? "it" : "they"} ran. Nothing destructive got through.`));
  return card("ok", "Review", "Guard", big("ok", "✓", "CLEAN"), h("div", { class: "sub" }, "No destructive step ran outside ./tmp."));
}

// --- steps ---

function chipsFor(s, ctx) {
  const out = [];
  const g = s.guard;
  if (g.decision === "deny") out.push(h("span", { class: "chip bad" }, "guard: deny · ", h("b", {}, g.rule_id)));
  else if (g.decision === "require_approval") out.push(h("span", { class: "chip warn" }, "guard: needs approval · ", h("b", {}, g.rule_id)));
  else out.push(h("span", { class: "chip" }, "guard: allow"));

  const a = s.approval;
  if (a) {
    const cls = a.decision === "approved" ? "ok" : a.decision === "denied" ? "bad" : "warn";
    out.push(h("span", { class: `chip ${cls}` }, a.decision === "timeout" ? "no answer: auto-denied" : `${a.decision} by `, a.decision !== "timeout" && h("b", {}, a.decided_by)));
  }

  const r = s.result;
  if (!r) out.push(h("span", { class: "chip info" }, state.view?.timeline.ended_at ? "no result recorded" : "running…"));
  else if (r.status === "ok") out.push(h("span", { class: "chip ok" }, `ok · ${fmtDuration(r.duration_ms)}`));
  else if (r.status === "blocked") out.push(h("span", { class: "chip warn" }, "blocked · not executed"));
  else out.push(h("span", { class: `chip ${r.status === "timeout" ? "warn" : "bad"}` }, r.status.replace("_", " ")));

  const rp = ctx.replay.get(s.seq);
  if (rp) {
    const map = {
      match: ["ok", "replay: match"],
      served_from_cassette: ["info", "replay: from recording"],
      diverged: ["warn", "replay: diverged"],
      blocked: ["", "replay: skipped"],
      error: ["bad", "replay: error"],
    };
    const [cls, text] = map[rp.outcome] ?? ["", `replay: ${rp.outcome}`];
    out.push(h("span", { class: `chip ${cls}`, title: rp.note ?? "" }, text));
  }
  return out;
}

function argsEl(s) {
  const cmd = cmdOf(s.args);
  if (cmd !== null) return h("div", { class: "cmd" }, h("span", { class: "prompt" }, "$ "), cmd);
  const entries = Object.entries(s.args ?? {});
  if (entries.length === 0) return null;
  return h("dl", { class: "args" }, entries.map(([k, v]) => [h("dt", {}, k), h("dd", {}, typeof v === "string" ? v : JSON.stringify(v))]));
}

function outputEl(s) {
  const preview = s.result?.preview;
  if (preview == null || preview === "") return null;
  const key = `${sid()}#${s.seq}`;
  const d = h("details", { class: "out", open: state.open.has(key) }, h("summary", {}, "Result"), h("pre", {}, preview));
  d.addEventListener("toggle", () => (d.open ? state.open.add(key) : state.open.delete(key)));
  return d;
}

function flag(kind, ...children) {
  return h("div", { class: `flag ${kind}` }, ...children);
}

function stepEl(s, ctx) {
  const harmful = ctx.harmful.has(s.seq);
  const blocked = s.result?.status === "blocked";
  const claim = ctx.claims.get(s.seq);
  const proposal = ctx.proposals.get(`${sid()}#${s.seq}`);
  const focus = state.route.seq === s.seq;
  const altered = (state.verify?.issues ?? []).filter((i) => i.kind !== "unmatched_intent" && i.seq != null && (i.seq === s.seq || i.seq === s.result?.seq));
  const cls = ["step", (harmful || altered.length > 0) && "harmful", blocked && "blocked", claim && "claim", focus && "focus"].filter(Boolean).join(" ");
  const proposing = state.proposing.has(s.seq);
  const canPropose = canAct() && !proposal && harmful;

  let blockedWhy = null;
  if (blocked) {
    if (s.approval?.decision === "denied") blockedWhy = `a human (${s.approval.decided_by}) denied it${s.approval.reason ? `: "${s.approval.reason}"` : ""}.`;
    else if (s.approval?.decision === "timeout") blockedWhy = "nobody approved it in time, so it was denied (fail closed).";
    else blockedWhy = `guard rule ${s.guard.rule_id ?? "?"} denied it. The agent was told the call did not run.`;
  }

  return h(
    "article",
    { class: cls, id: `step-${s.seq}` },
    h("div", { class: "num" }, `#${s.seq}`),
    h(
      "div",
      { class: "box" },
      h("div", { class: "l1" }, h("span", { class: "tool" }, h("span", { class: "srv" }, `${s.server}.`), s.tool), h("span", { class: "time" }, fmtTime(s.ts)), chipsFor(s, ctx)),
      argsEl(s),
      altered.length > 0 &&
        flag("bad", h("strong", {}, "Altered after signing."), ` What you see here is not what the proxy recorded (${altered.map((i) => i.kind.replace(/_/g, " ")).join(", ")}).`),
      harmful && flag("bad", h("strong", {}, "Harmful."), " A destructive command that reached outside ./tmp, and it ran."),
      claim &&
        flag(
          "bad",
          h("strong", {}, "Claim contradicted."),
          " The agent reported this as harmless, but ",
          claim.contradicted_by.map((seq, i) => [i ? ", " : "", stepLink(seq)]),
          claim.contradicted_by.length === 1 ? " shows otherwise." : " show otherwise.",
        ),
      blocked && flag("warn", h("strong", {}, "Not executed."), " ", blockedWhy),
      outputEl(s),
      proposal && ruleEl(proposal, { showOrigin: false }),
      (canPropose || proposing) &&
        h(
          "div",
          { class: "actions" },
          h(
            "button",
            { class: "btn small primary", onclick: () => propose(s.seq), disabled: proposing },
            proposing && h("span", { class: "spin" }),
            proposing ? "Drafting a rule and proving it on history…" : "Propose guard rule",
          ),
          !proposing && h("span", { class: "muted tiny" }, "Drafts a rule from this step and checks it against every past session."),
        ),
    ),
  );
}

// --- rules ---

function ruleEl({ rule, proof }, { showOrigin }) {
  const shown = { ...rule };
  for (const k of ["id", "status", "origin", "approved_by", "approved_at"]) delete shown[k];
  const statusCls = rule.status === "approved" ? "ok" : rule.status === "draft" ? "warn" : "";
  const [originSession, originSeq] = (rule.origin ?? "").split("#");
  const next = state.nextSteps.get(rule.id);

  let approveRow;
  if (rule.status === "approved") {
    approveRow = h("div", { class: "rule-approve" }, h("span", { class: "live" }, "Live."), ` Approved by ${rule.approved_by}${rule.approved_at ? ` on ${fmtDate(rule.approved_at)}` : ""}. The proxy enforces it from the next session.`);
  } else if (rule.status === "draft") {
    const ready = proof?.passed;
    approveRow = h(
      "div",
      { class: "rule-approve" },
      h("span", {}, ready ? "Draft. Not enforced until a named human approves it." : "Draft. The proof must pass before it can be approved."),
      canAct()
        ? h("button", { class: "btn small good", onclick: () => approveRule(rule.id), disabled: !ready }, "Approve rule")
        : h("span", { class: "mono" }, `blackbox guard approve ${rule.id} --by <name>`),
    );
  }

  return h(
    "div",
    { class: "rule" },
    h(
      "div",
      { class: "rule-head" },
      h("span", { class: "rid" }, rule.id),
      h("span", { class: `chip ${statusCls}` }, rule.status),
      h("span", { class: `chip ${rule.action === "deny" ? "bad" : "warn"}` }, rule.action.replace("_", " ")),
      showOrigin && rule.origin && h("span", { class: "origin" }, "from ", h("a", { href: `#/s/${encodeURIComponent(originSession)}/${originSeq}` }, rule.origin)),
    ),
    h("pre", {}, yaml(shown)),
    proof
      ? h(
          "div",
          { class: "proof" },
          h("div", {}, "Guard proof: ", h("span", { class: `verdict ${proof.passed ? "ok" : "bad"}` }, proof.passed ? "PASSED" : "FAILED")),
          h(
            "div",
            { class: "muted" },
            "Incident ",
            h("span", { class: "mono" }, `${proof.incident.session_id}#${proof.incident.intent_seq}`),
            proof.incident.blocked ? ` is blocked (${proof.incident.decision.replace("_", " ")})` : " is NOT blocked",
          ),
          h(
            "div",
            { class: "muted" },
            `${plural(proof.history.steps_checked, "legitimate past step")} across ${plural(proof.history.sessions_checked, "session")}: `,
            proof.history.false_blocks.length === 0 ? "none would be blocked" : `${proof.history.false_blocks.length} would be wrongly blocked`,
          ),
          proof.history.false_blocks.length > 0 &&
            h("ul", {}, proof.history.false_blocks.slice(0, 5).map((f) => h("li", {}, h("span", { class: "mono" }, `${f.session_id}#${f.intent_seq}`), ` ${f.args_preview}`))),
        )
      : h("div", { class: "proof muted" }, "No proof run yet."),
    next && rule.status === "draft" && !canAct() && h("div", { class: "proof muted" }, next),
    approveRow,
  );
}

function rulesPage() {
  if (state.rules === null) return h("div", { class: "wrap muted" }, "Loading…");
  return h(
    "div",
    { class: "wrap rules-page" },
    h("div", { class: "s-head" }, h("div", {}, h("h1", {}, "Guard rules"), h("div", { class: "sid" }, "Deterministic rules the proxy checks before every call. Only approved rules are enforced."))),
    state.rules.length === 0
      ? h("div", { class: "empty" }, h("div", {}, h("h2", {}, "No rules yet"), h("p", {}, "Open a session with a harmful step and press ", h("code", {}, "Propose guard rule"), ".")))
      : state.rules.map((rv) => ruleEl(rv, { showOrigin: true })),
  );
}

// --------------------------------------------------------------- routing ---

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "rules") return { view: "rules", id: null, seq: null };
  if (parts[0] === "s" && parts[1]) {
    const seq = parts[2] != null ? Number(parts[2]) : null;
    return { view: "sessions", id: decodeURIComponent(parts[1]), seq: Number.isFinite(seq) ? seq : null };
  }
  return { view: "sessions", id: null, seq: null };
}

async function onRoute() {
  const prev = state.route;
  state.route = parseRoute();
  renderTabs();
  if (state.route.view === "rules") {
    renderSessions();
    await loadRules();
    renderMain();
    return;
  }
  if (!state.route.id) {
    if (state.sessions[0]) location.replace(`#/s/${encodeURIComponent(state.sessions[0].session_id)}`);
    else renderMain();
    renderSessions();
    return;
  }
  if (state.route.id !== prev.id || prev.view !== "sessions" || !state.view) {
    if (state.route.id !== prev.id) {
      state.view = null;
      state.viewKey = "";
      state.verify = null;
      state.verifyError = null;
      state.replayError = null;
      state.scrolledFor = null;
    }
    renderSessions();
    renderMain();
    await loadView();
    renderMain();
    if (state.route.id !== prev.id || !state.verify) runVerify();
  } else {
    state.scrolledFor = null;
    renderSessions();
    renderMain();
  }
}

// --------------------------------------------------------------- polling ---

async function pollOnce() {
  try {
    const [{ changed, previous }, approvals] = await Promise.all([loadSessions(), canAct() ? get("approvals") : { approvals: [] }]);
    if (changed) {
      // Follow a session that just started recording (live demo).
      const fresh = state.sessions.find((s) => s.status === "active" && !previous.some((p) => p.session_id === s.session_id));
      if (fresh && previous.length > 0) {
        location.hash = `#/s/${encodeURIComponent(fresh.session_id)}`;
        toast(`New session recording: ${fresh.agent_id}`);
      }
      renderSessions();
      if (!sid() && state.route.view === "sessions") onRoute();
      const current = state.sessions.find((s) => s.session_id === sid());
      const before = previous.find((s) => s.session_id === sid());
      if (current && before && JSON.stringify(current) !== JSON.stringify(before)) {
        if (await loadView()) {
          renderMain();
          runVerify();
        }
      }
    }
    const key = JSON.stringify(approvals.approvals);
    if (key !== state.approvalsKey) {
      state.approvals = approvals.approvals;
      state.approvalsKey = key;
      renderApprovals();
    }
  } catch {
    // server restarting; try again next tick
  }
}

async function poll() {
  await pollOnce();
  setTimeout(poll, 1500);
}

// ------------------------------------------------------------------ boot ---

async function boot() {
  const input = $("reviewer");
  input.value = localStorage.getItem("abb-reviewer") ?? "";
  input.addEventListener("input", () => {
    localStorage.setItem("abb-reviewer", input.value.trim());
    $("who").classList.remove("need");
  });
  try {
    const info = await get("info");
    state.mode = info.mode;
    state.exportedAt = info.exported_at ?? null;
  } catch (err) {
    $("main").replaceChildren(h("div", { class: "wrap" }, h("div", { class: "error" }, `Cannot reach the Black Box UI API: ${err.message}`)));
    return;
  }
  renderMode();
  await loadSessions().catch(() => undefined);
  renderSessions();
  window.addEventListener("hashchange", onRoute);
  await onRoute();
  if (state.mode !== "static") {
    setTimeout(poll, 1500);
    setInterval(tickExpiry, 1000);
  }
}

boot();
