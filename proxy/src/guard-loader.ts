import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  GUARD_FACTORY_EXPORT,
  paths,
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
 * Loads Role B's evaluator (guard/ exports `createGuardEvaluator`, see contracts/src/policy.ts).
 * Policy file: config.policy_file if set, else <dataDir>/policies/rules.yaml (where
 * `blackbox guard draft/approve` write). No file means no rules.
 *
 * Fails closed: if a policy file exists but cannot be loaded or is invalid, the proxy
 * refuses to start rather than silently running without the rules.
 */
export async function loadGuard(config: LoadedConfig, dataDir?: string): Promise<GuardEvaluator> {
  // Default: the file `blackbox guard draft/approve` writes, so approved rules just work.
  const configured = config.policy_file ? resolve(config.baseDir, config.policy_file) : null;
  const file = configured ?? (dataDir ? join(paths.policiesDir(dataDir), "rules.yaml") : null);
  if (!file) return allowAll;
  if (!existsSync(file)) {
    // An explicitly configured policy_file that is missing (typo, unmounted volume, failed
    // deploy) must not silently mean "no rules": refuse to start.
    if (configured) {
      throw new Error(
        `policy_file ${file} is configured but does not exist. Refusing to run without the expected guard rules ` +
          `(fix the path, or remove policy_file to use ${dataDir ? join(paths.policiesDir(dataDir), "rules.yaml") : "the default"}).`,
      );
    }
    log(`no policy file at ${file} (the default location); running without rules until one is approved`);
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
