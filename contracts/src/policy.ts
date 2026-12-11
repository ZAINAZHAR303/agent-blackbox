/**
 * Guard rule format. Rules live in YAML (policy_file in servers.json) and must
 * validate against policy.schema.json. Role B writes the parser and evaluator,
 * Role A calls the evaluator from the proxy before forwarding each call.
 *
 * Evaluation (deterministic, no LLM at runtime):
 *  1. Only rules with status "approved" are enforced live. "draft" rules are only
 *     used by the guard proof.
 *  2. A rule TRIGGERS on a call when:
 *       - `tool` matches "<server>.<tool>" ("*" wildcards allowed), AND
 *       - every `match` regex matches its argument (stringified), AND
 *       - `allow_if` is NOT satisfied (if present).
 *     rate_limit rules trigger when the call would exceed max_calls in per_seconds.
 *  3. If several rules trigger, the most severe action wins: deny > require_approval.
 *     Ties go to the rule listed first.
 *  4. If none trigger, the decision is "allow" with rule_id null.
 */

export type RuleAction = "deny" | "require_approval";
export type RuleStatus = "draft" | "approved" | "disabled";

export interface Rule {
  /** Unique, kebab-case, e.g. "no-delete-outside-tmp". */
  id: string;
  description?: string;
  /** "<server>.<tool>" pattern, e.g. "shell.run_command", "files.*", "*". */
  tool: string;
  /**
   * Argument regexes (JavaScript syntax). Key = argument name, or a JSON pointer
   * starting with "/" for nested values. All must match for the rule to apply.
   */
  match?: Record<string, string>;
  /** Exceptions: if any condition here holds, the rule does not trigger. */
  allow_if?: {
    /** Every path-like argument resolves under one of these roots. */
    path_under?: string[];
    /** Argument regexes that make the call acceptable. */
    args_match?: Record<string, string>;
  };
  /** Optional rate limit instead of (or in addition to) argument matching. */
  rate_limit?: {
    max_calls: number;
    per_seconds: number;
  };
  action: RuleAction;
  status: RuleStatus;
  /** Incident this rule came from: "<session_id>#<seq>". */
  origin?: string;
  /** Named human who approved it. Required when status is "approved". */
  approved_by?: string;
  approved_at?: string;
}

export interface PolicyFile {
  version: 1;
  rules: Rule[];
}

/** What the evaluator returns for one call. */
export interface GuardEvaluation {
  decision: "allow" | RuleAction;
  rule_id: string | null;
  /** Every rule that triggered, for the UI and guard proof. */
  triggered: string[];
}
