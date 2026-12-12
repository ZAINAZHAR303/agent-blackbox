import type { IntentRecord, PolicyFile, Rule } from "@abb/contracts";
import { collectPaths, shellSegments } from "./evaluate.js";

const SHELL_KEY = /^(cmd|command|script|shell|bash|sh)$/i;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function uniqueId(base: string, policy: PolicyFile | undefined): string {
  const taken = new Set(policy?.rules.map((r) => r.id) ?? []);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * Deterministic starting point for a rule from a bad step. The human reviews and edits it;
 * guard proof then shows what it would wrongly block. (An LLM may later improve the draft,
 * but it never decides at runtime.)
 *
 *  - shell step touching paths -> "<program> needs approval unless it only touches ./tmp or /tmp"
 *  - shell step without paths  -> "<program> needs approval"
 *  - anything else             -> "this tool needs approval" (broad: expect to tighten it)
 */
export function draftRuleFromIntent(intent: IntentRecord, existing?: PolicyFile): Rule {
  const origin = `${intent.session_id}#${intent.seq}`;
  const tool = `${intent.server}.${intent.tool}`;
  const shellKey = Object.keys(intent.args).find((k) => SHELL_KEY.test(k) && typeof intent.args[k] === "string");

  if (shellKey) {
    const program = shellSegments(String(intent.args[shellKey]))[0]?.[0]?.split("/").pop();
    if (program) {
      const touchesPaths = collectPaths(intent.args).length > 0;
      const rule: Rule = {
        id: uniqueId(touchesPaths ? `no-${program}-outside-tmp` : `review-${program}`, existing),
        description: touchesPaths
          ? `${program} is only allowed inside ./tmp or /tmp. Anything else needs a human. (Drafted from ${origin}.)`
          : `${program} needs a human to approve. (Drafted from ${origin}.)`,
        tool,
        // also catches the program after ; && || | so "ls && rm -rf ./data" cannot slip through
        match: { [shellKey]: `(^|[;&|])\\s*${escapeRe(program)}(\\s|$)` },
        action: "require_approval",
        status: "draft",
        origin,
      };
      if (touchesPaths) rule.allow_if = { path_under: ["./tmp", "/tmp"] };
      return rule;
    }
  }
  return {
    id: uniqueId(`review-${intent.server}-${intent.tool}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), existing),
    description: `Calls to ${tool} need a human to approve. Broad on purpose: tighten with match/allow_if. (Drafted from ${origin}.)`,
    tool,
    action: "require_approval",
    status: "draft",
    origin,
  };
}
