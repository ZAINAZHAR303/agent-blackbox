/**
 * @abb/proxy
 * Owner: A: Proxy lead + integrator
 *
 * MCP proxy: forwards every message, writes intent/result records, tokens, redaction, genesis, guard enforcement.
 *
 * Build list:
 *  - [ ] M1: start upstream servers from servers.json, expose tools as <server>__<tool>, forward one tools/call
 *  - [ ] M1: write raw intent (before forwarding) and result (after) records to records.jsonl
 *  - [ ] per-agent tokens (BLACKBOX_TOKEN) -> agent_id
 *  - [ ] genesis record: tool definition hashes + workspace snapshot
 *  - [ ] redaction, then wire chain/ signing and guard/ evaluation
 */

import { exposedToolName, type IntentRecord } from "@abb/contracts";

export const PACKAGE = "@abb/proxy";

/** Placeholder proving cross-package imports work; replaced in M1. */
export type PendingIntent = Pick<IntentRecord, "server" | "tool" | "args">;
export const describeIntent = (i: PendingIntent): string => `${exposedToolName(i.server, i.tool)}(${JSON.stringify(i.args)})`;
