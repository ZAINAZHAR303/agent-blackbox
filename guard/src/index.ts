/**
 * @abb/guard
 * Owner: B: Integrity + Guard
 *
 * YAML rule parser and deterministic evaluator (used live by the proxy) plus the guard proof runner.
 *
 *   const policy = loadPolicyIfExists(join(dataDir, "policies", "rules.yaml"));
 *   const guard = new Evaluator(policy);                 // one per session
 *   const { decision, rule_id } = guard.evaluate({ server, tool, args });
 */
export const PACKAGE = "@abb/guard";

export {
  PolicyError,
  compilePattern,
  validatePolicy,
  parsePolicy,
  loadPolicy,
  loadPolicyIfExists,
  policyFileHash,
  serializePolicy,
  savePolicy,
  approveRule,
} from "./policy.js";
export {
  Evaluator,
  evaluate,
  toolMatches,
  getArg,
  collectPaths,
  pathsUnder,
  shellSegments,
  ruleTriggersStatically,
  type GuardCall,
  type EvaluateOptions,
} from "./evaluate.js";
export {
  proveRule,
  listSessionIds,
  intentToCall,
  writeGuardProof,
  readGuardProof,
  formatProof,
  approvalBlocker,
  type ProveOptions,
} from "./proof.js";
export { draftRuleFromIntent } from "./draft.js";
export {
  draftRuleWithLlm,
  sanitizeLlmRule,
  anthropicCompleter,
  openAiCompatCompleter,
  DEFAULT_MODEL,
  type Completer,
  type LlmDraftOptions,
  type LlmDraftResult,
} from "./draft-llm.js";