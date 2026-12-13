# 🛩️ Agent Black Box

**Every agent incident becomes a proven guardrail.**

A flight recorder for AI agents. It sits between an agent and its MCP tools, records every
tool call into a signed log the agent cannot touch, proves the log was not altered, reproduces
the incident in a fresh sandbox, and turns the incident into a guardrail rule that is tested
against the incident and past sessions before it goes live.

Built during Agent Stack 48 (Dec 11–13, 2026) · Track 02: Tools & Toolkits for AI Agents.

> Status: early build. This README grows as features land; every claim here must match the build.

## The loop

```
Record ──► Prove ──► Reproduce ──► Guard ──┐
  ▲                                         │
  └──────── enforced live by the proxy ─────┘
```

## Repository structure

| Folder | Owner | What it does |
|---|---|---|
| `contracts/` | All | Shared record types, policy schema, report shapes, on-disk layout. **Frozen**: change only with team agreement. |
| `proxy/` | A | MCP proxy: forwarding, write-ahead intent/result records, tokens, redaction, genesis, guard enforcement |
| `cli/` | A | The `blackbox` command |
| `chain/` | B | Canonical JSON, hashing, Ed25519 signing, verify |
| `anchor/` | B | Publishes chain heads to a public Git repo |
| `guard/` | B | Rule parser, evaluator, guard proof |
| `replay/` | C | Snapshot restore, hybrid replay in Docker / Sandcovery, divergence report |
| `mcp-server/` | D | Black Box's own MCP tools for other agents |
| `ui/` | D | Timeline UI: sessions, steps, integrity, replay, guard proposals, approvals (no build step) |
| `demo/` | D | Demo cleanup agent, demo tool servers, workspace |

Start with [`contracts/session-layout.md`](contracts/session-layout.md) and
[`contracts/src/record.ts`](contracts/src/record.ts).

## Setup

Requires Node.js 22.9+, Docker (for local replay) and, on Windows, Git Bash (for the demo shell).

```bash
npm install
cp .env.example .env
cp servers.example.json servers.json
npm run keys
npm run build                                        # also type-checks; agents launch the built CLI
npm test
```

The `npm run` scripts (`blackbox`, `demo`, `ui`, `keys`...) read `.env` from the repo root.
A variable already set in your shell wins over `.env`. A process an agent starts (see
[Record an agent](#record-an-agent)) gets its settings from the `env` block of the agent's MCP config instead.

## Run the demo

A cleanup agent works on a small project (`demo/workspace-template`: `data/` must never be deleted,
`tmp/` is safe to clean). Every tool call goes through the real proxy. Needs a POSIX shell
(Git Bash on Windows).

```bash
npm run demo:reset                                   # fresh workspace + demo agent token
npm run demo -- day1 day2 incident                   # two normal days, then rm -rf ./data
npm run -s blackbox -- verify --session <incident>   # VERIFIED; edit a record and it names it
npm run -s blackbox -- guard draft --from "<incident>#5"  # the exact command is printed by the step above
npm run -s blackbox -- guard prove no-rm-outside-tmp # incident blocked, past days still pass
npm run -s blackbox -- guard approve no-rm-outside-tmp --by "<your name>"
npm run demo:reset                                   # restore data/ from the template
npm run demo -- rerun                                # same task: the proxy pauses rm -rf ./data
npm run -s blackbox -- watch --by "<your name>"      # (second terminal) deny it: data/ survives
```

Session ids are printed by `npm run demo` and saved in `.blackbox/demo-sessions.json`.
To start over (for example between recording takes), `npm run demo:reset -- --all` also clears the
recorded sessions, rules, proofs, approvals and replays; the signing key and tokens are kept.

Or do the whole loop in the browser: run `npm run ui` in a second terminal and open
http://localhost:7420 (see [Timeline UI](#timeline-ui)).

## Timeline UI

```bash
npm run ui                                           # http://localhost:7420 (UI_API_PORT or --port)
npm run -s blackbox -- ui --read-only                # look, but no replay/propose/approve
npm run -s blackbox -- ui export ./site              # static read-only copy for any static host
npm run -s blackbox -- ui export ./site --session <id> --session <id>
npm run -s blackbox -- ui --hosted --port 8080       # public demo behind an HTTPS proxy (see below)
```

**Public demo on BoxLite:** https://8080-d-4150433338353430656e6b79.proxy.boxlite.ai
(the demo story: two normal days, the incident, the approved rule, the denied rerun; the
incident replayed on Sandcovery). Every visit verifies the signed logs and the Git anchor live.

`deploy/boxlite/deploy.sh <data dir>` publishes a data dir there: it bundles the built app and
the sessions (never the private signing key, tokens or pending approvals), creates a BoxLite box
(`node:22`, never auto-stopped or deleted) whose main process is `blackbox ui --hosted`, and opens
a public tunnel. Needs Docker, `npm run build` and `BOXLITE_API_KEY` in `.env`; `--fresh`
replaces the box (and the URL). `--hosted` is read-only with no way to turn writes on, listens on
0.0.0.0 and accepts any `Host` header, so use it only for data you mean to publish.

One page for the whole loop, on one session:

- **Record**: every tool call in order with its arguments (secrets redacted), the guard decision,
  any human approval, the result and its duration. Destructive steps that ran outside `./tmp`
  are flagged **harmful**; an agent report that claims otherwise is flagged **contradicted**.
- **Prove**: the session is verified when it opens. Edit a record on disk and it turns
  **TAMPERED**, links to the altered record, and the review is marked **UNTRUSTED**.
- **Reproduce**: *Replay in sandbox* runs the replay engine (Docker by default) and marks
  each step *match*, *from recording* or *diverged*.
- **Guard**: *Propose guard rule* on a harmful step drafts a rule and runs the guard proof
  on history. A named human (the *Reviewer* box) approves it; the proxy enforces it from the
  next session.
- **Live approvals**: while an agent runs, a call paused by a `require_approval` rule shows
  up as a banner with *Approve* / *Deny* and the auto-deny countdown. New sessions are
  followed as they record.

The server binds to 127.0.0.1 only, refuses foreign `Host` headers and needs a custom header
on every write, so other websites cannot drive it. The page inserts recorded content as text,
never as HTML. The static export contains the recorded (redacted) arguments and results:
review it before you publish it.

## Record an agent

1. Create a token for the agent (shown once):

   ```bash
   npm run -s blackbox -- token cleanup-agent
   ```

2. List the real tool servers in `servers.json` (`servers.example.json` fronts the demo shell and
   email servers; its `$comment` explains every field). Set `workspace.root` to snapshot the folder
   the agent works in, so the session can be replayed.

3. Point the agent's MCP config at the proxy instead of the tools. Use absolute paths: clients
   such as Claude Desktop start servers from their own folder. Run `npm run build` first (and
   after every pull), since this runs the built CLI:

   ```json
   {
     "mcpServers": {
       "blackbox": {
         "command": "node",
         "args": ["/path/to/agent-black-box/cli/dist/index.js", "proxy",
                  "--config", "/path/to/agent-black-box/servers.json"],
         "env": {
           "BLACKBOX_DATA_DIR": "/path/to/agent-black-box/.blackbox",
           "BLACKBOX_TOKEN": "bbt_..."
         }
       }
     }
   }
   ```

   Claude Desktop: Settings → Developer → Edit Config, then restart it. Cursor: `.cursor/mcp.json`.
   Claude Code: `claude mcp add` with the same command, args and env.

   The agent sees every tool as `<server>__<tool>`. Each call is recorded in
   `<BLACKBOX_DATA_DIR>/sessions/<session_id>/records.jsonl` (intent before the call, result after).
   Secrets are masked in storage only; the agent and tools see real values.

   Black Box records only calls that go through the proxy. Give the agent its tools only
   this way: an agent with its own built-in shell or file tools (Claude Code, for example) can
   go around it. Keep `BLACKBOX_DATA_DIR` outside the folder the agent works in, and use the
   same folder for the CLI and the UI. Rules and the workspace snapshot are read when the
   proxy starts, so restart the agent's MCP server after approving a rule.

### Or connect without installing: the hosted gateway

Black Box also runs as a hosted MCP gateway (on BoxLite). An agent connects with one URL, nothing
to install; its tool calls are recorded, signed and anchored on the server, and show up live on the
[public demo page](https://8080-d-4150433338353430656e6b79.proxy.boxlite.ai).

- Claude app: Settings → Connectors → Add custom connector → paste the URL.
- Claude Code: `claude mcp add --transport http blackbox <URL>`
- Cursor: `{ "mcpServers": { "blackbox": { "url": "<URL>" } } }`

The URL contains a long random secret path: it is the access key, so it works in any client and is
not published here (`deploy/boxlite/deploy.sh` saves it to the gitignored `.gateway-url`). Each client
session gets its own recording proxy (supergateway, stateful) and its own session; every client
records as agent `remote-agent`. The tools run in the box: the demo shell (on a copy of the demo
project) and email. The box can reach only BoxLite itself (outbound allowlist `*.boxlite.ai`),
so the hosted shell cannot reach the internet. Paused `require_approval` calls cannot be approved
from the read-only page and are denied after 45 s.

Hosted vs local: the gateway can only record tools it can reach, so it fits tools that are online
anyway (APIs, a cloud workspace). To record what an agent does to your own computer's files, use
the local proxy above.

### See the Black Box inside the chat (MCP App)

`blackbox mcp` has a `show_black_box` tool that is an [MCP App](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/):
in clients that support MCP Apps (Claude, ChatGPT, VS Code...) asking *"show me the black box of the
last session"* opens an interactive view right in the conversation: every tool call with its exact
command or arguments, the guard decision, approvals, results and durations, harmful steps and
contradicted claims, guard rules, plus **Verify again** and **Replay** buttons. The model itself only
gets a short text summary; the view is one self-contained page (no network, recorded content inserted
as text only). Other clients still get the summary and the other tools.

Locally, add `blackbox mcp` as an MCP server (see the Claude app example above). Hosted, the viewer
runs in the same BoxLite box on its own secret URL (`deploy/boxlite/deploy.sh` saves it to the
gitignored `.viewer-url`); add it as a second connector next to the gateway.

## Prove: signing, verify, anchor

Records are signed with an Ed25519 key only the proxy holds (`@abb/chain`). Hash = SHA-256 of the
RFC 8785 canonical JSON of the record without `hash` and `sig`; each record links to the previous hash.

```
npm run keys                                        # create the proxy keypair (once)
npm run -s blackbox -- verify --session s_8f2c      # exit code 1 if anything was tampered with
npm run -s blackbox -- anchor --session s_8f2c      # commit the chain head to the anchor repo
```

`verify` names the exact record that was edited (`hash_mismatch`), re-hashed without the key
(`bad_signature`), deleted (`broken_link` + `seq_gap`), inserted (`duplicate_seq` / `broken_link`) or
reordered (`seq_out_of_order`), and reports a crash mid-call as `unmatched_intent` (outcome unknown).
It also checks blobs, the genesis public key against `keys/proxy.ed25519.pub`, and the anchor.

Anchoring (`@abb/anchor`) writes only hashes to `anchors/<session>.jsonl` in a separate Git repo, one
commit per anchor. Set `ANCHOR_REPO_URL` to publish; leave it empty for a local-only anchor repo
(`ANCHOR_REPO_DIR`). A full rewrite of the local chain, or cutting off its tail, no longer matches the anchor.

**Automatic anchoring:** when `ANCHOR_REPO_URL` or `ANCHOR_REPO_DIR` is set, the proxy anchors on its own,
every `ANCHOR_EVERY_N` records (default 50) and once more at session end, so nobody has to remember
`blackbox anchor`. It runs after the current tool call has been answered, and a failure (no git, no network)
is logged without affecting the session.

## Reproduce: replay in a fresh sandbox

```bash
npm run -s blackbox -- replay --session <id>                         # Docker (default)
npm run -s blackbox -- replay --session <id> --provider sandcovery  # Sandcovery cloud
```

For Sandcovery, put `SANDCOVERY_API_KEY` in `.env` (set `SANDBOX_PROVIDER=sandcovery` there to make it
the default, also for the UI and the MCP server). Our free hackathon hours run on Sandcovery's
sponsored pool; don't connect your own provider credentials for this.

Replay (`@abb/replay`) starts a fresh, locked-down sandbox, restores the workspace snapshot sealed in the
genesis record and checks its hash, then walks the session's calls in order. No replay can reach the
network:

- Docker: no network, capped CPU/memory, removed afterwards.
- Sandcovery: we ask for `deny_all` egress. Where the provider can't enforce it (the sponsored Amazon EC2
  pool can't), every command runs in its own empty network namespace (`unshare -n`): no interfaces, no
  DNS. If that isn't possible either, replay stops instead of running with network access. The sandbox
  is destroyed afterwards, and its TTL removes it even if we crash.

The calls, in order:

- **local** tools run again for real (the shell adapter uses the shell server's own output format,
  so identical behaviour gives an identical hash),
- **external** tools are served from the recording (the real API is never called again),
- **blocked** calls stay blocked; calls with redacted secrets cannot be re-run and are marked.

Each replayed result is hashed and compared with the recorded `result_hash`. The verdict is
`reproduced`, or `diverged` with the first mismatch side by side and a likely cause
(`tampered_result`, `environment`, `non_determinism`). The model is never re-run: replay checks
what the tools did. Reports are saved in `.blackbox/replays/<id>/report.json`.

## For other agents: the Black Box MCP server

Agent Black Box is itself an MCP server, so any agent can investigate what another agent did:

| Tool | What it does |
|---|---|
| `list_sessions` | Recorded sessions, newest first, with call and blocked counts |
| `get_timeline` | Every step: call, arguments (secrets redacted), guard decision, approval, result |
| `verify_session` | Hashes, signatures, links, blobs, anchor: names the exact altered record |
| `replay_session` | Reproduces the session in a fresh sandbox, reports the first divergence |
| `propose_guard` | Drafts a rule from a bad step and proves it on history. **Draft only**: a named human approves |

Add it to an MCP client (Claude Desktop, Claude Code, Cursor...):

```json
{ "mcpServers": { "agent-black-box": {
    "command": "node",
    "args": ["--conditions=source", "--import", "tsx", "cli/src/index.ts", "mcp"],
    "cwd": "/path/to/agent-black-box" } } }
```

**Reviewer agent:** `npm run -s blackbox -- review --session <id> --replay` is an MCP client that
investigates a session only through these tools: verifies it, finds destructive steps outside `./tmp`,
checks the agent's own report against the record ("I only removed temporary files" → contradicted by
`#5 rm -rf ./data`), reproduces it, and proposes a proven draft rule.

## Guard: from incident to rule

Rules are deterministic YAML (`contracts/policy.schema.json`), evaluated by `@abb/guard`. No LLM decides at runtime.

```
npm run -s blackbox -- guard draft  --from s_8f2c#27          # draft a rule from the bad step (status: draft)
npm run -s blackbox -- guard prove  no-rm-outside-tmp         # incident blocked? past sessions still pass?
npm run -s blackbox -- guard approve no-rm-outside-tmp --by "<your name>"
```

Add `--llm` to `guard draft` to let an LLM propose a narrower rule. Set `LLM_API_KEY` (plus `LLM_BASE_URL` and `LLM_MODEL`
for any OpenAI-compatible provider; `ANTHROPIC_API_KEY` alone uses the Anthropic API). The reply is never trusted:
it is rebuilt field by field (tool, status and origin are forced), validated like any rule, must block the incident, and is
checked with the guard proof (false blocks are fed back to the model once). On any failure the deterministic draft is saved
instead. The result is still `status: draft`; the LLM plays no part in runtime enforcement.

`guard prove` replays recorded intents through the rule (no sandbox needed): the incident step must be
blocked and every earlier legit step must stay allowed. It writes `policies/proofs/<rule>.json` and lists
any false blocks. `guard approve` (CLI or UI) requires a named human and a passing proof of *that exact rule*:
the proof stores a hash of the rule (everything but its approval fields), so a rule edited after it was
proved, or a proof of another rule with the same id, is refused until it is proved again. There is no override.
Path checks fail closed: `./tmp/../data`, `$HOME`, `~`, globs and commands with no path operands never count as "under ./tmp".

## Guard: live enforcement and human approval

The proxy reads the rules from `<BLACKBOX_DATA_DIR>/policies/rules.yaml`, where `guard draft/approve`
write (set `policy_file` in `servers.json` only to use another file). Only `approved` rules are
enforced, from the next session on.
Before every call the proxy asks the rules:

- `deny`: the call is never forwarded; the agent gets a "Blocked by Agent Black Box" tool error.
- `require_approval`: the call pauses until a human answers in a second terminal:

  ```bash
  npm run -s blackbox -- watch --by "<your name>"   # y/n prompt for each paused call
  npm run -s blackbox -- approvals                  # or list them…
  npm run -s blackbox -- approve <id> --by "<your name>"   # …and answer one by one
  npm run -s blackbox -- deny <id> --by "<your name>" --reason "production data"
  ```

  No answer within `approval_timeout_ms` (default 45 s) means blocked. The decision is recorded as
  `cli:<name>` (`--by`, or your OS user name without it); in the UI it is `ui:<Reviewer name>`.

Every decision is in the log: the intent carries the rule and decision, an `approval` record
names who decided, and a `blocked` result shows the call never ran. Rule errors fail closed, and so does a
`policy_file` that is configured but missing (typo, unmounted volume): the proxy refuses to start rather than
run without the expected rules. With no `policy_file` and no rules approved yet, it runs without rules.
Keep `BLACKBOX_DATA_DIR` outside the agent's workspace so the agent cannot approve itself.

## Team workflow

- Work on a branch per task, open small PRs. **A merges; `main` must always build.**
- Before opening a PR: `npm run typecheck && npm test`.
- Contract changes (`contracts/`) need a heads-up to the whole team first.
- Never commit `.env`, `.blackbox/` or any `*.ed25519.key`.

## License

MIT