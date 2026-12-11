import type { Redaction } from "@abb/contracts";
import { sha256 } from "./recorder.js";

/**
 * Secret redaction for STORAGE only. The agent and the tools always see the original
 * values; only what is written to disk is masked. Each masked value keeps its hash in
 * the record, so redaction never weakens verification.
 *
 * Pattern-based: it catches common key formats and sensitive field names, but can miss
 * unusual secrets. Treat logs as sensitive anyway.
 */

interface Pattern {
  kind: string;
  re: RegExp;
  /** Capture group holding the secret; 0 = the whole match. */
  group?: number;
}

const PATTERNS: Pattern[] = [
  { kind: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "openai_key", re: /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "stripe_key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { kind: "aws_access_key_id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: "slack_token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: "blackbox_token", re: /\bbbt_[0-9a-f]{48}\b/g },
  { kind: "bearer_token", re: /\bBearer\s+([A-Za-z0-9._~+/-]{16,}=*)/g, group: 1 },
  { kind: "url_password", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:([^\s@/]+)@/gi, group: 1 },
  // .env style lines: API_KEY=..., DB_PASSWORD="...", export GITHUB_TOKEN=...
  {
    kind: "env_secret",
    re: /^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*[ \t]*=[ \t]*["']?([^\s"'#]+)/gm,
    group: 1,
  },
];

/** Object keys whose string value is masked entirely, whatever it looks like. */
const SENSITIVE_KEY =
  /^(?:.*[_-])?(?:api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|token|access[_-]?token|refresh[_-]?token|authorization|private[_-]?key|credentials?)$/i;

export const placeholder = (kind: string) => `[REDACTED:${kind}]`;

/** RFC 6901 JSON pointer segment. */
const escapePointer = (segment: string) => segment.replaceAll("~", "~0").replaceAll("/", "~1");

export interface RedactionResult<T> {
  value: T;
  redactions: Redaction[];
}

export function redactString(input: string, path: string, out: Redaction[]): string {
  let text = input;
  for (const { kind, re, group = 0 } of PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, (...m: unknown[]) => {
      const match = m[0] as string;
      const secret = m[group] as string | undefined;
      // Skip empty matches and values an earlier, more specific pattern already masked.
      if (!secret || secret.includes("[REDACTED:")) return match;
      out.push({ path, kind, value_hash: sha256(secret) });
      return group === 0 ? placeholder(kind) : match.replace(secret, placeholder(kind));
    });
  }
  return text;
}

function walk(value: unknown, path: string, out: Redaction[]): unknown {
  if (typeof value === "string") return redactString(value, path, out);
  if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}/${i}`, out));
  if (value && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      const childPath = `${path}/${escapePointer(key)}`;
      if (SENSITIVE_KEY.test(key) && (typeof v === "string" || typeof v === "number") && String(v).length > 0) {
        out.push({ path: childPath, kind: "sensitive_field", value_hash: sha256(String(v)) });
        copy[key] = placeholder("sensitive_field");
      } else {
        copy[key] = walk(v, childPath, out);
      }
    }
    return copy;
  }
  return value;
}

/**
 * Returns a redacted deep copy (the input is never modified) plus one Redaction per
 * masked value. `basePath` prefixes every pointer, e.g. "/args" or "/result".
 */
export function redact<T>(value: T, basePath = ""): RedactionResult<T> {
  const redactions: Redaction[] = [];
  const copy = walk(value, basePath, redactions) as T;
  return { value: copy, redactions };
}
