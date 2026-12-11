import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  GUARD_FACTORY_EXPORT,
  type CreateGuardEvaluator,
  type GuardEvaluation,
  type GuardEvaluator,
} from "@abb/contracts";
import type { LoadedConfig } from "./config.js";
import { log } from "./log.js";

/** Used when no policy is configured: every call is allowed, policy_hash is null. */
export const allowAll: GuardEvaluator = {
  policyHash: null,
  rules: [],
  evaluate: (): GuardEvaluation => ({ decision: "allow", rule_id: null, triggered: [] }),
};

/**
 * Loads Role B's evaluator for config.policy_file. guard/ must export
 * `createGuardEvaluator` (see contracts/src/policy.ts).
 *
 * Fails closed: if a policy file is configured but cannot be loaded, the proxy
 * refuses to start rather than silently running without the rules.
 */
export async function loadGuard(config: LoadedConfig): Promise<GuardEvaluator> {
  if (!config.policy_file) return allowAll;
  const file = resolve(config.baseDir, config.policy_file);
  if (!existsSync(file)) {
    log(`no policy file at ${file}; running without rules`);
    return allowAll;
  }
  const mod = (await import("@abb/guard")) as Record<string, unknown>;
  const factory = mod[GUARD_FACTORY_EXPORT] as CreateGuardEvaluator | undefined;
  if (typeof factory !== "function") {
    throw new Error(
      `policy file ${file} is configured, but @abb/guard does not export ${GUARD_FACTORY_EXPORT} yet. ` +
        `Remove policy_file from servers.json to run without rules.`,
    );
  }
  const evaluator = await factory(file);
  const approved = evaluator.rules.filter((r) => r.status === "approved").length;
  log(`policy loaded: ${approved} approved rule(s) enforced, ${evaluator.rules.length - approved} not enforced`);
  return evaluator;
}
