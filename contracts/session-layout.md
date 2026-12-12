# Session layout and data rules

All runtime data lives under `BLACKBOX_DATA_DIR` (default `./.blackbox`, gitignored).
Use the helpers in `contracts/src/layout.ts` instead of building paths by hand.

```
.blackbox/
├── keys/
│   ├── proxy.ed25519.key        PRIVATE signing key. Proxy only. Never commit, never put in a sandbox.
│   └── proxy.ed25519.pub        Public key (also sealed in every genesis record)
├── tokens.json                  { "<sha256 of token>": "<agent_id>" }; raw tokens are never stored
├── sessions/
│   └── s_8f2c41d09a3b7e15/
│       ├── records.jsonl        Append-only chain. One canonical JSON record per line.
│       └── meta.json            Cached index (agent, times, status, head). Rebuildable.
├── blobs/
│   └── sha256/ab/cdef…          Content-addressed: file name = hex digest of its bytes
├── policies/
│   ├── rules.yaml               Guard rules (validate against contracts/policy.schema.json)
│   └── proofs/<rule_id>.json    GuardProofReport for each rule
├── replays/
│   └── r_…/report.json          ReplayReport
├── approvals/                   Paused require_approval calls (transient)
│   ├── <session>-<seq>.request.json    ApprovalRequest, written by the proxy
│   └── <session>-<seq>.decision.json   ApprovalDecision, written by `blackbox approve|deny|watch` or the UI
└── anchor-repo/                 Local clone of the public anchor repo (Role B)
```

## Who writes what

| Path | Writer | Readers |
|---|---|---|
| `sessions/*/records.jsonl` | **Proxy only** (A), through the chain library (B) | Everyone |
| `sessions/*/meta.json` | Proxy (A) | UI API, CLI, MCP server |
| `blobs/` | Proxy (A) for results, snapshots; replay (C) may add replay outputs | Everyone |
| `keys/` | `npm run keys` / `blackbox keys` (B) | Proxy only (private), everyone (public) |
| `tokens.json` | `blackbox token <agent_id>` (A) | Proxy |
| `policies/` | Guard tools (B), human approval via CLI | Proxy, UI |
| `replays/` | Replay engine (C) | UI, CLI, MCP server |
| `approvals/*.request.json` | Proxy (A) | CLI, UI |
| `approvals/*.decision.json` | Human via CLI (A) or UI (D) | Proxy |

**Keep `BLACKBOX_DATA_DIR` outside the agent's workspace.** If the agent's file tools can
reach it, the agent could write its own approval decision.

## Rules every role relies on

1. **One proxy process = one session = one chain.** It fronts every server in `servers.json`.
   The agent sees tools as `<server>__<tool>`. Records store `server` and `tool` separately.
2. **Session lifetime** = one MCP client connection, from `initialize` until the client
   disconnects. It always starts with a genesis record (seq 0) and ends with
   `session_end` when shut down cleanly.
3. **Write-ahead:** the intent record is appended **and flushed (fsync)** before the call is
   forwarded. The result record is appended after the upstream answers.
   An intent without a result = "outcome unknown". Never fake a result.
4. **Append only.** Records are never rewritten. Corrections are new records.
5. **Identity:** `agent_id` comes from the token the agent presents
   (`BLACKBOX_TOKEN` env var for stdio, `Authorization: Bearer` for HTTP), looked up in
   `tokens.json`. No valid token = no session.
6. **Redaction happens before hashing for storage** but the original value's hash is kept
   in `redactions[].value_hash`, `args_hash` and `result_hash`.
7. **Large payloads** go to the blob store; only their hash enters the chain. Each result
   record also keeps a short `preview` for the UI.
8. **Snapshots:** when `workspace.snapshot_on_start` is true, the proxy tars and gzips the
   workspace root at session start, stores it as a blob, and seals its hash in genesis.
9. **Line format:** each line of `records.jsonl` is the canonical JSON of the full record
   (including `hash` and `sig`), followed by `\n`. Readers must tolerate a truncated last line
   (a crash mid-write) and report it as an issue rather than crash.

## ID formats

| ID | Format | Example |
|---|---|---|
| Session | `s_` + 16 hex | `s_8f2c41d09a3b7e15` |
| Replay | `r_` + 16 hex | `r_03be9a771c2d4f60` |
| Agent token | `bbt_` + 48 hex | shown once at creation |
| Step reference | `<session_id>#<seq>` | `s_8f2c41d09a3b7e15#27` |
| Rule | kebab-case | `no-delete-outside-tmp` |
