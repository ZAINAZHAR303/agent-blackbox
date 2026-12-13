# Agent Black Box

A flight recorder for AI agents.

When an agent deletes the wrong folder, emails the wrong person or quietly reports that
everything went fine, you usually find out late and have little to go on. Agent Black Box sits
between an agent and its tools and keeps an exact, signed record of every tool call. From that
record you can prove what happened, reproduce it in a sandbox, and turn the incident into a rule
that stops it next time, after the rule has been tested against your past sessions.

**Live demo:** https://8080-d-4150433338353430656e6b79.proxy.boxlite.ai
(read-only; the signatures and the Git anchor are checked again on every visit)

Built in 48 hours by Guardrail Labs at Agent Stack 48, December 2026
(Track 02: Tools & Toolkits for AI Agents). It is a working prototype, not a hardened product:
see [Security model and limits](#security-model-and-limits).

---

## What it does

The whole idea is one loop, and every stage works on the same record.

```
  Record  ──►  Prove  ──►  Reproduce  ──►  Guard
    ▲                                        │
    └────────── enforced by the proxy ───────┘
```

**Record.** Black Box is an MCP proxy. The agent connects to it instead of to its tools, and it
forwards each call. Before a call runs it writes an *intent* record (who asked for what, and what
the guard decided); after the call it writes the *result*. Secrets are masked in the log; the
agent and the tools still see the real values.

**Prove.** Every record is hashed and chained to the previous one, and signed with an Ed25519 key
that only the proxy holds. `verify` names the exact record that was edited, deleted, inserted or
reordered. The latest hash can also be pushed to a separate Git repository, so that even a complete
rewrite of the log is detectable.

**Reproduce.** When a session starts, the proxy seals a snapshot of the agent's workspace into the
first record. Replay restores that snapshot in a fresh sandbox with no network (Docker locally, or
Sandcovery in the cloud), re-runs the local tool calls, serves external ones from the recording,
and compares every result with what was recorded: *reproduced*, or *diverged* at a named step.

**Guard.** From a harmful step you draft a rule in a few lines of YAML. Before it can go live it
is *proved*: it must block the incident and must not block any of the legitimate steps in your past
sessions. Then a named person approves it, and the proxy enforces it from the next session. A rule
can deny a call outright or pause it until someone approves it.

The timeline UI shows all of this on one page per session, and the same record is available to
other agents through Black Box's own MCP server, including an interactive view that opens inside
Claude or ChatGPT.

---

## Try it in five minutes

You need Node.js 22.9 or newer. Replay needs Docker (or a Sandcovery key). On Windows, the demo
shell needs Git Bash.

```bash
npm install
cp .env.example .env
npm run keys            # the proxy's signing key, created once
npm run build
```

The demo is a small cleanup agent working on a toy project where `data/` must never be deleted and
`tmp/` is safe to clear. Every call goes through the real proxy.

```bash
npm run demo:reset
npm run demo -- day1 day2 incident     # two normal days, then the agent runs rm -rf ./data
npm run ui                             # open http://localhost:7420
```

In the UI, open the session marked *1 harmful*. You will see the deleted folder, the email in
which the agent claimed it only removed temporary files, and the verdicts for the whole session.
From there:

1. **Prove:** edit any line of `.blackbox/sessions/<id>/records.jsonl`. A few seconds later the session
   reads *Tampered* and points at the record you changed. Undo the edit and it is verified again.
2. **Reproduce:** press *Replay in sandbox*.
3. **Guard:** on the harmful step press *Propose guard rule*, type your name in *Reviewer* and approve
   it once the proof has passed.
4. Run `npm run demo:reset` and `npm run demo -- rerun`. The agent tries the same thing, the call
   pauses, and the UI asks you to approve or deny it. Deny it and `data/` survives.

The same steps work from the terminal; `npm run demo` prints the exact commands for the session it
just recorded. `npm run demo:reset -- --all` clears everything except the key and tokens.

---

## Connect your own agent

There are three ways in. All of them produce the same record.

### 1. Local proxy (records what the agent does on your machine)

Create a token for the agent. It is shown once.

```bash
npm run -s blackbox -- token my-agent
```

List the agent's real tools in `servers.json`. `servers.example.json` is a working example, and
its `$comment` explains every field. Set `workspace.root` to the folder the agent works in, so its
sessions can be replayed.

Then point the agent at the proxy instead of at the tools. Use absolute paths, because desktop
apps start servers from their own folder:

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

Where this goes: in the Claude app, Settings → Developer → Edit Config (then restart the app); in
Cursor, `.cursor/mcp.json`; in Claude Code, `claude mcp add` with the same command, arguments and
environment. The agent sees each tool as `<server>__<tool>`.

Two things matter here. Black Box only sees calls that go through it, so an agent that also has
its own built-in shell or file tools (Claude Code, Codex, Cursor) can go around it; the Claude app's
chat is the cleanest test. And keep `BLACKBOX_DATA_DIR` outside the folder the agent works in, so
the agent cannot edit its own record or approve its own calls.

### 2. Hosted gateway (no install)

The same proxy also runs as a hosted MCP endpoint on BoxLite. An agent connects with a URL:

- Claude app: Settings → Connectors → Add custom connector
- Claude Code: `claude mcp add --transport http blackbox <URL>`
- Cursor: `{ "mcpServers": { "blackbox": { "url": "<URL>" } } }`

The URL contains a long random path that acts as its key, so it is not published here;
`deploy/boxlite/deploy.sh` writes it to the git-ignored `.gateway-url`. Each client session gets
its own recording proxy and appears on the public demo page as agent `remote-agent`. The tools run
inside the box (the demo shell on a copy of the demo project, and email), and the box can reach
nothing on the internet except BoxLite itself.

A hosted gateway can only record tools it can reach, so it suits tools that live online anyway.
To record what an agent does to the files on your own computer, use the local proxy.

To publish your own copy, run `deploy/boxlite/deploy.sh <data dir>` (needs Docker, `npm run build` and
`BOXLITE_API_KEY` in `.env`). It sets up the read-only UI, the gateway and the in-chat viewer on one
box, and saves the two secret URLs to `.gateway-url` and `.viewer-url`. The box signs the gateway's
sessions with the data folder's own key, so publish a demo-only data folder, never one whose key you
rely on.

### 3. Inside the chat

`blackbox mcp` is an MCP server for looking at recordings. Its `show_black_box` tool is an
[MCP App](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/): in Claude, ChatGPT and
other clients that support MCP Apps, asking *"show me the black box of the last session"* opens the
record inside the conversation, with every call, its exact command, the verdicts, the guard rules
and *Verify* / *Replay* buttons. The model itself only receives a short text summary. Clients
without MCP Apps support still get the summary and the other tools.

| Tool | What it does |
|---|---|
| `show_black_box` | The interactive record of a session (the latest by default) |
| `list_sessions` | Recorded sessions, newest first, with call and blocked counts |
| `get_timeline` | Every step: call, arguments (secrets masked), guard decision, approval, result |
| `verify_session` | Hashes, signatures, chain links, blobs and anchor; names the altered record |
| `replay_session` | Reproduces the session in a fresh sandbox and reports the first divergence |
| `propose_guard` | Drafts a rule from a bad step and proves it on history; a person approves it |

Add it like any local server, with `["/path/to/agent-black-box/cli/dist/index.js", "mcp"]` as the
arguments and `BLACKBOX_DATA_DIR` in its environment. A hosted copy runs next to the gateway; its
URL is saved to `.viewer-url`.

`npm run -s blackbox -- review --session <id> --replay` is a small reviewer agent built on these
tools. It verifies the session, finds destructive steps, checks the agent's own report against the
record ("I only removed temporary files" is contradicted by `#5 rm -rf ./data`), reproduces the
session and proposes a rule.

---

## How it works

```
 agent ──MCP──► proxy ──MCP──► tools (shell, files, email, any MCP server)
                  │
                  ├─ intent record ─┐
                  ├─ guard check    ├─► sessions/<id>/records.jsonl  (signed, hash-chained)
                  └─ result record ─┘        │
                                             ├─► anchor repo (latest hash, Git)
                                             ├─► replay (Docker / Sandcovery)
                                             └─► UI, MCP server, reviewer agent
```

**The record.** One session is one append-only JSONL file. The first record seals the agent's
identity (from its token, never from what it claims), the workspace snapshot and the proxy's public
key. Each record's hash is SHA-256 over its RFC 8785 canonical JSON without the `hash` and `sig`
fields, and it includes the previous record's hash. Start with
[`contracts/session-layout.md`](contracts/session-layout.md) and
[`contracts/src/record.ts`](contracts/src/record.ts).

**Verification** reports `hash_mismatch` (edited), `bad_signature` (re-hashed without the key),
`broken_link` and `seq_gap` (deleted), `duplicate_seq` (inserted), `seq_out_of_order` (reordered)
and `unmatched_intent` (the proxy stopped mid-call, outcome unknown). It also checks stored blobs,
the public key in the first record and the anchor.

**Anchoring.** With `ANCHOR_REPO_URL` (a public Git repo) or `ANCHOR_REPO_DIR` (local only) set,
the proxy commits the latest hash every `ANCHOR_EVERY_N` records (50 by default) and once more when
the session ends. Only hashes leave the machine. A failed anchor is logged and does not stop the
session.

**Replay** restores the sealed snapshot and checks its hash, then walks the calls in order. Local
tools run again for real; external tools (email, APIs) are served from the recording and never
called again; blocked calls stay blocked; calls whose arguments contained masked secrets cannot be
re-run and are marked as such. Every result is hashed and compared. The model is not re-run: replay
checks what the tools did. In Docker the sandbox has no network. On Sandcovery we ask for no
outbound traffic, and where the provider cannot enforce that (the sponsored Amazon EC2 pool cannot),
each command runs in its own empty network namespace; if even that fails, replay stops.

**Guard rules** are deterministic YAML ([`contracts/policy.schema.json`](contracts/policy.schema.json)).
No model decides anything at runtime. A rule matches a tool and its arguments, can exempt paths
(`allow_if: path_under`), and either denies the call or pauses it for approval (45 seconds, then it
is denied). Path checks fail closed: `./tmp/../data`, `$HOME`, `~`, globs and commands without path
operands never count as "inside ./tmp".

A proof replays recorded intents through the rule: the incident must be blocked and no earlier
legitimate step may be. The proof stores a hash of the exact rule it tested, and approval is refused
if the rule has changed since, so a rule cannot be weakened between proof and approval. There is no
override. `guard draft --llm` can ask a model for a narrower rule, but its answer is rebuilt field
by field, validated and proved like any other draft.

The proxy reads approved rules from `<BLACKBOX_DATA_DIR>/policies/rules.yaml` when a session starts.
If `servers.json` names a `policy_file` that does not exist, the proxy refuses to start rather than
run without the rules you expected.

---

## Command reference

| Command | |
|---|---|
| `blackbox token <agent>` | Create a token for an agent (shown once) |
| `blackbox proxy --config servers.json` | Run the recording proxy (the agent starts this) |
| `blackbox verify --session <id>` | Check a session; exit code 1 if anything was altered |
| `blackbox anchor --session <id>` | Commit the latest hash to the anchor repo |
| `blackbox replay --session <id> [--provider sandcovery]` | Reproduce a session in a sandbox |
| `blackbox guard draft --from "<id>#<seq>" [--llm]` | Draft a rule from a step |
| `blackbox guard prove <rule>` | Prove a rule against the incident and history |
| `blackbox guard approve <rule> --by "<name>"` | Make a proved rule live |
| `blackbox watch --by "<name>"` | Answer paused calls as they arrive |
| `blackbox approvals` · `approve <id>` · `deny <id>` | The same, one call at a time (`--by`, `--reason`) |
| `blackbox ui [--read-only]` | The timeline UI on http://localhost:7420 |
| `blackbox ui export <dir>` | A static, read-only copy for any static host |
| `blackbox mcp` | The MCP server for other agents |
| `blackbox review --session <id> [--replay]` | The reviewer agent |

Run them as `npm run -s blackbox -- <command>`. The npm scripts read `.env`; a variable already set
in your shell wins.

---

## Security model and limits

What it is designed to catch: an agent, or anyone with access to its workspace, changing or
deleting what was recorded; a claim that contradicts the record; a rule that would break normal
work; a rule edited after it was tested; and an approval nobody gave.

What it does not do, or does not do yet:

- It only sees tool calls routed through it. Built-in tools of an agent, other connectors and the
  model's own reasoning are not recorded.
- `verify` trusts the public key stored in the data folder. Someone who can rewrite both the log and
  that key can forge a consistent chain; a public anchor catches this, but anchoring is optional.
  Protect the data folder, and enable `ANCHOR_REPO_URL` where it matters.
- Secret masking is pattern-based. Treat logs as sensitive.
- Guard path checks are a careful filter over shell syntax, not a sandbox. They need adversarial
  testing before you rely on them for hostile agents.
- Replay re-runs shell tools only; other local tools are served from the recording. A reproduced
  verdict is strong evidence about tool behaviour, not a re-run of the whole session.
- On Windows, the file permissions on keys and tokens are not enforced.
- The hosted gateway gives every client the same agent identity, and its paused calls cannot be
  approved from the read-only page (they are denied after 45 seconds).

The local UI listens on 127.0.0.1 only, rejects foreign `Host` headers and requires a custom header
on every write, so other websites cannot drive it. All pages insert recorded content as text, never
as HTML.

---

## Repository layout

| Folder | |
|---|---|
| `contracts/` | Record types, policy schema, report shapes, on-disk layout (shared by everything; change with care) |
| `proxy/` | The MCP proxy: forwarding, intent and result records, tokens, masking, snapshots, enforcement |
| `chain/` | Canonical JSON, hashing, Ed25519 signing, verification |
| `anchor/` | Publishing hashes to a Git repository |
| `guard/` | Rule parser, evaluator, proofs |
| `replay/` | Snapshot restore and replay in Docker or Sandcovery |
| `mcp-server/` | Black Box's own MCP tools, the reviewer agent and the in-chat view |
| `ui/` | The timeline UI (plain HTML, CSS and JavaScript; no build step) |
| `cli/` | The `blackbox` command |
| `demo/` | The cleanup agent, its tool servers and the toy workspace |
| `deploy/boxlite/` | Publishing the UI, the gateway and the viewer on BoxLite |

## Development

```bash
npm run build      # type-checks and builds every package
npm test           # the full suite
```

Work on a branch, keep pull requests small and run both commands before opening one. Never commit
`.env`, `.blackbox/`, `*.ed25519.key`, `.gateway-url` or `.viewer-url`.

## License

MIT
