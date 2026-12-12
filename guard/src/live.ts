import type { CreateGuardEvaluator, GuardCall, GuardEvaluation, GuardEvaluator } from "@abb/contracts";
import { Evaluator } from "./evaluate.js";
import { loadPolicy, policyFileHash } from "./policy.js";

/**
 * Entry point the proxy loads at startup (contracts: CreateGuardEvaluator, GUARD_FACTORY_EXPORT).
 *
 * Loads and validates the policy file once per session (a PolicyError stops the proxy:
 * fail closed), seals the hash of the file's exact bytes, and enforces only approved
 * rules. One Evaluator per session, so rate limits see the session's earlier calls.
 */
export const createGuardEvaluator: CreateGuardEvaluator = (policyFile: string): GuardEvaluator => {
  const policy = loadPolicy(policyFile);
  const policyHash = policyFileHash(policyFile);
  const evaluator = new Evaluator(policy, { rules: "approved" });
  return {
    policyHash,
    rules: policy.rules,
    evaluate(call: GuardCall): GuardEvaluation {
      const at = Date.parse(call.ts);
      return evaluator.evaluate({
        server: call.server,
        tool: call.tool,
        args: call.args,
        ...(Number.isFinite(at) ? { at } : {}),
      });
    },
  };
};
