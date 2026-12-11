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
| `ui/` | D | Timeline viewer (React) |
| `demo/` | D | Demo cleanup agent, demo tool servers, workspace |

Start with [`contracts/session-layout.md`](contracts/session-layout.md) and
[`contracts/src/record.ts`](contracts/src/record.ts).

## Setup

Requires Node.js 22+ and Docker (for local replay).

```bash
npm install
cp .env.example .env
cp servers.example.json servers.json
npm run typecheck
npm test
```

## Record an agent

1. Create a token for the agent (shown once):

   ```bash
   npm run -s blackbox -- token cleanup-agent
   ```

2. List the real tool servers in `servers.json` (see `servers.example.json`).
   Optionally set `workspace.root` to snapshot the folder the agent works in.

3. Point the agent's MCP config at the proxy instead of the tools. Example:

   ```json
   {
     "mcpServers": {
       "blackbox": {
         "command": "node",
         "args": ["--conditions=source", "--import", "tsx", "cli/src/index.ts", "proxy", "--config", "servers.json"],
         "cwd": "/path/to/agent-black-box",
         "env": { "BLACKBOX_TOKEN": "bbt_..." }
       }
     }
   }
   ```

   The agent sees every tool as `<server>__<tool>`. Each call is recorded in
   `.blackbox/sessions/<session_id>/records.jsonl` (intent before the call, result after).
   Secrets are masked in storage only; the agent and tools see real values.

## Team workflow

- Work on a branch per task, open small PRs. **A merges; `main` must always build.**
- Before opening a PR: `npm run typecheck && npm test`.
- Contract changes (`contracts/`) need a heads-up to the whole team first.
- Never commit `.env`, `.blackbox/` or any `*.ed25519.key`.

## License

MIT
