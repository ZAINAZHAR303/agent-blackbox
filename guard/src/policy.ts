import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { parse, stringify } from "yaml";
import type { PolicyFile, Rule } from "@abb/contracts";
import { sha256 } from "@abb/chain";

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ORIGIN_RE = /^[A-Za-z0-9_]+#[0-9]+$/;
const ACTIONS = ["deny", "require_approval"];
const STATUSES = ["draft", "approved", "disabled"];
const RULE_KEYS = new Set(["id", "description", "tool", "match", "allow_if", "rate_limit", "action", "status", "origin", "approved_by", "approved_at"]);

export class PolicyError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid policy:\n  - ${problems.join("\n  - ")}`);
    this.name = "PolicyError";
  }
}

/** Strip a leading (?i) and return a RegExp. Throws on an invalid pattern. */
export function compilePattern(source: string): RegExp {
  let flags = "";
  let body = source;
  const m = /^\(\?([imsu]+)\)/.exec(body);
  if (m) {
    flags = m[1]!;
    body = body.slice(m[0].length);
  }
  return new RegExp(body, flags);
}

function checkRegexMap(value: unknown, where: string, problems: string[]): void {
  if (value === undefined) return;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    problems.push(`${where} must be a map of argument -> regex`);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string" || v === "") problems.push(`${where}.${k} must be a non-empty regex string`);
    else {
      try {
        compilePattern(v);
      } catch (e) {
        problems.push(`${where}.${k} is not a valid regex: ${(e as Error).message}`);
      }
    }
  }
}

/** Validate against contracts/policy.schema.json (hand-rolled: no extra dependency). Returns problems. */
export function validatePolicy(value: unknown): string[] {
  const problems: string[] = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return ["policy must be a YAML map with version and rules"];
  const p = value as Record<string, unknown>;
  for (const k of Object.keys(p)) if (k !== "version" && k !== "rules") problems.push(`unknown top-level key "${k}"`);
  if (p.version !== 1) problems.push("version must be 1");
  if (!Array.isArray(p.rules)) {
    problems.push("rules must be a list");
    return problems;
  }
  const seen = new Set<string>();
  p.rules.forEach((raw, i) => {
    const at = `rules[${i}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      problems.push(`${at} must be a map`);
      return;
    }
    const r = raw as Record<string, unknown>;
    const label = typeof r.id === "string" ? `rule "${r.id}"` : at;
    for (const k of Object.keys(r)) if (!RULE_KEYS.has(k)) problems.push(`${label}: unknown key "${k}"`);
    if (typeof r.id !== "string" || !ID_RE.test(r.id)) problems.push(`${label}: id must be kebab-case`);
    else if (seen.has(r.id)) problems.push(`${label}: duplicate id`);
    else seen.add(r.id);
    if (typeof r.tool !== "string" || r.tool === "") problems.push(`${label}: tool is required, e.g. "shell.run_command"`);
    if (!ACTIONS.includes(r.action as string)) problems.push(`${label}: action must be deny or require_approval`);
    if (!STATUSES.includes(r.status as string)) problems.push(`${label}: status must be draft, approved or disabled`);
    if (r.status === "approved" && (typeof r.approved_by !== "string" || r.approved_by === "")) {
      problems.push(`${label}: an approved rule needs approved_by (no rule goes live without a named human)`);
    }
    if (r.origin !== undefined && (typeof r.origin !== "string" || !ORIGIN_RE.test(r.origin))) problems.push(`${label}: origin must look like s_xxx#27`);
    checkRegexMap(r.match, `${label}: match`, problems);
    if (r.allow_if !== undefined) {
      const a = r.allow_if as Record<string, unknown> | null;
      if (a === null || typeof a !== "object" || Array.isArray(a)) problems.push(`${label}: allow_if must be a map`);
      else {
        for (const k of Object.keys(a)) if (k !== "path_under" && k !== "args_match") problems.push(`${label}: allow_if has unknown key "${k}"`);
        if (a.path_under !== undefined && (!Array.isArray(a.path_under) || a.path_under.length === 0 || a.path_under.some((x) => typeof x !== "string"))) {
          problems.push(`${label}: allow_if.path_under must be a non-empty list of paths`);
        }
        checkRegexMap(a.args_match, `${label}: allow_if.args_match`, problems);
      }
    }
    if (r.rate_limit !== undefined) {
      const rl = r.rate_limit as Record<string, unknown> | null;
      const okInt = (n: unknown) => Number.isInteger(n) && (n as number) >= 1;
      if (rl === null || typeof rl !== "object" || !okInt(rl.max_calls) || !okInt(rl.per_seconds)) {
        problems.push(`${label}: rate_limit needs integer max_calls and per_seconds, both >= 1`);
      }
    }
  });
  return problems;
}

export function parsePolicy(yamlText: string): PolicyFile {
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch (e) {
    throw new PolicyError([`YAML syntax error: ${(e as Error).message}`]);
  }
  const problems = validatePolicy(doc);
  if (problems.length > 0) throw new PolicyError(problems);
  return doc as PolicyFile;
}

/** Load and validate a policy file. Throws PolicyError with every problem listed. */
export function loadPolicy(file: string): PolicyFile {
  return parsePolicy(readFileSync(file, "utf8"));
}

/** Like loadPolicy, but a missing file is an empty policy (nothing enforced). */
export function loadPolicyIfExists(file: string): PolicyFile {
  return existsSync(file) ? loadPolicy(file) : { version: 1, rules: [] };
}

/** Hash of the policy file bytes: what the genesis record seals as policy_hash. */
export function policyFileHash(file: string) {
  return sha256(readFileSync(file));
}

export function serializePolicy(policy: PolicyFile): string {
  return stringify(policy, { lineWidth: 0 });
}

export function savePolicy(file: string, policy: PolicyFile): void {
  const problems = validatePolicy(policy);
  if (problems.length > 0) throw new PolicyError(problems);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serializePolicy(policy));
}

/** Mark a rule approved by a named human. The only way a rule goes live. */
export function approveRule(policy: PolicyFile, ruleId: string, approvedBy: string, now: Date = new Date()): Rule {
  if (!approvedBy.trim()) throw new Error("approval needs a named human (approved_by)");
  const rule = policy.rules.find((r) => r.id === ruleId);
  if (!rule) throw new Error(`no rule "${ruleId}" in the policy`);
  rule.status = "approved";
  rule.approved_by = approvedBy.trim();
  rule.approved_at = now.toISOString();
  return rule;
}
