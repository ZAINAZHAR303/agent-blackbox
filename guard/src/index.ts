/**
 * @abb/guard
 * Owner: B: Integrity + Guard
 *
 * YAML rule parser and deterministic evaluator (used live by the proxy) plus the guard proof runner.
 *
 * Build list:
 *  - [ ] loadPolicy(file): PolicyFile (validate against contracts/policy.schema.json)
 *  - [ ] evaluate(policy, call): GuardEvaluation
 *  - [ ] proveRule(rule, incidentRef, sessions): GuardProofReport (history checked WITHOUT a sandbox)
 */

export const PACKAGE = "@abb/guard";
