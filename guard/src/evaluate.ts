import { posix } from "node:path";
import type { GuardEvaluation, PolicyFile, Rule, RuleAction } from "@abb/contracts";
import { compilePattern } from "./policy.js";

/** One tool call as the guard sees it. `tool` is the UPSTREAM tool name (no server__ prefix). */
export interface GuardCall {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** ms since epoch. Defaults to now. Only used by rate limits. */
  at?: number;
}

export interface EvaluateOptions {
  /** Which rules are enforced. Live proxy: "approved" (default). Guard proof: "all". */
  rules?: "approved" | "all";
}

// ------------------------------------------------------------ tool matching
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}
export function toolMatches(pattern: string, server: string, tool: string): boolean {
  return globToRegExp(pattern).test(`${server}.${tool}`);
}

// ----------------------------------------------------------- argument access
/** Look up an argument by name or by JSON pointer ("/env/API_KEY"). */
export function getArg(args: Record<string, unknown>, key: string): unknown {
  if (!key.startsWith("/")) return args[key];
  let cur: unknown = args;
  for (const raw of key.slice(1).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const stringify = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** True when EVERY regex matches its argument. A missing argument never matches. */
function allMatch(map: Record<string, string> | undefined, args: Record<string, unknown>): boolean {
  if (!map) return true;
  for (const [key, source] of Object.entries(map)) {
    const v = getArg(args, key);
    if (v === undefined || v === null) return false;
    if (!compilePattern(source).test(stringify(v))) return false;
  }
  return true;
}

// ------------------------------------------------------------- path checking
const PATH_ARG_NAMES = /^(path|paths|file|files|filename|filepath|dir|directory|folder|target|source|src|dest|destination|dst|cwd|from|to|output|out)$/i;
const SHELL_ARG_NAMES = /^(cmd|command|script|shell|bash|sh)$/i;
/** Base directory that relative paths and roots are resolved against (the tool's working directory). */
const BASE = "/__cwd__";

/** Split a shell command into segments of words. Understands quotes and ; && || | & newlines. */
export function shellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  const endWord = () => {
    if (started) words.push(cur);
    cur = "";
    started = false;
  };
  const endSeg = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < command.length) {
      cur += command[++i];
      started = true;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      endSeg();
    } else if (c === " " || c === "\t") {
      endWord();
    } else {
      cur += c;
      started = true;
    }
  }
  endSeg();
  return segments;
}

/** A path we cannot resolve statically (variables, ~, globs, substitutions) is never "under" anything. */
function resolvePath(p: string): string | null {
  if (/[$`~*?[\]{}]/.test(p) || p.includes("\0")) return null;
  return posix.resolve(BASE, p);
}

function isUnder(resolved: string, roots: string[]): boolean {
  return roots.some((root) => {
    const r = resolvePath(root);
    return r !== null && (resolved === r || resolved.startsWith(r.endsWith("/") ? r : r + "/"));
  });
}

/** Collect every path-like value in the arguments: named path args plus the operands of shell commands. */
export function collectPaths(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  const addValue = (v: unknown) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(addValue);
  };
  for (const [k, v] of Object.entries(args)) {
    if (PATH_ARG_NAMES.test(k)) addValue(v);
    else if (SHELL_ARG_NAMES.test(k) && typeof v === "string") {
      for (const words of shellSegments(v)) {
        // words[0] is the program; flags (-rf, --force) are not paths; redirect targets are paths
        for (const w of words.slice(1)) {
          if (w.startsWith("-") && w.length > 1) continue;
          out.push(w.replace(/^[0-9]*>{1,2}/, "").replace(/^</, ""));
        }
      }
    }
  }
  return out.filter((p) => p !== "");
}

/**
 * allow_if.path_under holds when there is at least one path-like argument and ALL of them
 * resolve under one of the roots. No paths at all, or one we cannot resolve, means NOT satisfied:
 * the guard fails closed.
 */
export function pathsUnder(args: Record<string, unknown>, roots: string[]): boolean {
  const found = collectPaths(args);
  if (found.length === 0) return false;
  return found.every((p) => {
    const r = resolvePath(p);
    return r !== null && isUnder(r, roots);
  });
}

// ------------------------------------------------------------- evaluation
const SEVERITY: Record<RuleAction, number> = { deny: 2, require_approval: 1 };

/** Does a rule's static part (tool, match, allow_if) trigger on this call? Rate limit is separate. */
export function ruleTriggersStatically(rule: Rule, call: GuardCall): boolean {
  if (!toolMatches(rule.tool, call.server, call.tool)) return false;
  if (!allMatch(rule.match, call.args)) return false;
  if (rule.allow_if) {
    const { path_under, args_match } = rule.allow_if;
    if (path_under && pathsUnder(call.args, path_under)) return false;
    if (args_match && Object.keys(args_match).length > 0 && allMatch(args_match, call.args)) return false;
  }
  return true;
}

/**
 * Stateful evaluator. The proxy keeps ONE per session so rate limits see earlier calls.
 * Deterministic: the same policy and the same call sequence always give the same decisions.
 */
export class Evaluator {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private policy: PolicyFile,
    private readonly opts: EvaluateOptions = {},
  ) {}

  /** Swap in a newly approved policy without losing rate-limit history. */
  setPolicy(policy: PolicyFile): void {
    this.policy = policy;
  }

  evaluate(call: GuardCall): GuardEvaluation {
    const at = call.at ?? Date.now();
    const scope = this.opts.rules ?? "approved";
    const triggered: Rule[] = [];

    for (const rule of this.policy.rules) {
      if (rule.status === "disabled") continue;
      if (scope === "approved" && rule.status !== "approved") continue;
      if (!ruleTriggersStatically(rule, call)) continue;
      if (rule.rate_limit) {
        // every call that reaches this point counts, whether or not this one exceeds the limit
        const windowMs = rule.rate_limit.per_seconds * 1000;
        const recent = (this.hits.get(rule.id) ?? []).filter((t) => at - t < windowMs);
        recent.push(at);
        this.hits.set(rule.id, recent);
        if (recent.length <= rule.rate_limit.max_calls) continue; // within the limit
      }
      triggered.push(rule);
    }

    if (triggered.length === 0) return { decision: "allow", rule_id: null, triggered: [] };
    // most severe wins; ties go to the rule listed first (sort is stable)
    const winner = [...triggered].sort((a, b) => SEVERITY[b.action] - SEVERITY[a.action])[0]!;
    return { decision: winner.action, rule_id: winner.id, triggered: triggered.map((r) => r.id) };
  }
}

/** One-shot evaluation with no rate-limit history. */
export function evaluate(policy: PolicyFile, call: GuardCall, opts: EvaluateOptions = {}): GuardEvaluation {
  return new Evaluator(policy, opts).evaluate(call);
}
