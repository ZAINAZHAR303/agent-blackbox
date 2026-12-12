/**
 * @abb/anchor
 * Owner: B: Integrity + Guard
 *
 * Publishes chain heads (hashes only, never log content) to a separate Git repo and reads
 * them back for `verify`. The commit history gives an independent timestamp, and a rewrite
 * of the whole local chain no longer matches what was anchored.
 *
 * Layout of the anchor repo:   anchors/<session_id>.jsonl   one {session_id, seq, head_hash, ts} per line
 * Every anchor is its own commit, so `git log` is the public timeline.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isHash, type BlackBoxRecord, type Hash } from "@abb/contracts";
import { readRecords, type AnchorEntry, type AnchorLookup } from "@abb/chain";

export const PACKAGE = "@abb/anchor";

export interface AnchorConfig {
  /** Remote URL (or local path) of the public anchor repo. Empty: local-only anchor repo, nothing is pushed. */
  repoUrl?: string;
  /** Local clone / working directory. */
  dir: string;
  /** Default "main". */
  branch?: string;
}

export interface AnchorResult {
  /** Commit sha of the anchor. */
  ref: string;
  seq: number;
  head_hash: Hash;
  /** false when there is no remote, or the push failed (the commit still exists locally). */
  pushed: boolean;
  /** Set when a push or fetch failed; anchoring never throws because of the network. */
  warning: string | null;
}

/** Config from ANCHOR_REPO_URL / ANCHOR_REPO_DIR (see .env.example). Returns null if no directory is derivable. */
export function anchorConfigFromEnv(env: NodeJS.ProcessEnv = process.env, dataDirPath?: string): AnchorConfig | null {
  const repoUrl = env.ANCHOR_REPO_URL?.trim() || undefined;
  const dir = env.ANCHOR_REPO_DIR?.trim() || (dataDirPath ? join(dataDirPath, "anchor-repo") : "");
  if (!dir) return null;
  return { repoUrl, dir };
}

export function anchorEveryN(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ANCHOR_EVERY_N);
  return Number.isInteger(n) && n > 0 ? n : 50;
}

/** True when `seq` crossed an every-N boundary since the last anchored seq (or is the final record). */
export function anchorDue(seq: number, lastAnchoredSeq: number | null, everyN: number): boolean {
  return seq - (lastAnchoredSeq ?? -1) >= everyN;
}

function git(cfg: AnchorConfig, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync("git", args, {
      cwd: cfg.dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch (e) {
    if (opts.allowFail) return "";
    const err = e as { stderr?: string; message: string };
    throw new Error(`git ${args[0]} failed: ${(err.stderr || err.message).toString().trim()}`);
  }
}

const branchOf = (cfg: AnchorConfig) => cfg.branch ?? "main";
const anchorFile = (cfg: AnchorConfig, sessionId: string) => join(cfg.dir, "anchors", `${sessionId}.jsonl`);

/** Clone (or init) the anchor repo once. Safe to call repeatedly. */
export function ensureAnchorRepo(cfg: AnchorConfig): void {
  if (!existsSync(join(cfg.dir, ".git"))) {
    mkdirSync(dirname(cfg.dir), { recursive: true });
    if (cfg.repoUrl) {
      execFileSync("git", ["clone", "--", cfg.repoUrl, cfg.dir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    } else {
      mkdirSync(cfg.dir, { recursive: true });
      execFileSync("git", ["init", "-q", cfg.dir], { stdio: "ignore" });
    }
  }
  // A clone of an empty remote may sit on another default branch name.
  git(cfg, ["checkout", "-q", "-B", branchOf(cfg)], { allowFail: true });
  git(cfg, ["config", "user.name", "blackbox-anchor"]);
  git(cfg, ["config", "user.email", "anchor@blackbox.local"]);
  git(cfg, ["config", "commit.gpgsign", "false"]);
}

/** Bring in newer anchors from the remote. Returns a warning string on failure. */
function sync(cfg: AnchorConfig): string | null {
  if (!cfg.repoUrl) return null;
  try {
    git(cfg, ["fetch", "-q", "origin"]);
    const remoteHas = git(cfg, ["rev-parse", "--verify", "-q", `origin/${branchOf(cfg)}`], { allowFail: true });
    if (remoteHas) git(cfg, ["merge", "-q", "--ff-only", `origin/${branchOf(cfg)}`], { allowFail: true });
    return null;
  } catch (e) {
    return `could not fetch the anchor repo: ${(e as Error).message}`;
  }
}

/**
 * Commit the chain head of a session to the anchor repo (and push when a remote is set).
 * Appends one line to anchors/<session>.jsonl and commits it. Only hashes are written.
 */
export function anchorHead(
  cfg: AnchorConfig,
  head: { sessionId: string; seq: number; hash: Hash; ts?: string },
): AnchorResult {
  if (!isHash(head.hash)) throw new Error(`not a hash: ${String(head.hash)}`);
  ensureAnchorRepo(cfg);
  let warning = sync(cfg);

  const file = anchorFile(cfg, head.sessionId);
  mkdirSync(dirname(file), { recursive: true });
  const line = JSON.stringify({ session_id: head.sessionId, seq: head.seq, head_hash: head.hash, ts: head.ts ?? new Date().toISOString() });
  appendFileSync(file, line + "\n");
  git(cfg, ["add", "--", join("anchors", `${head.sessionId}.jsonl`)]);
  git(cfg, ["commit", "-q", "-m", `anchor ${head.sessionId} seq=${head.seq} head=${head.hash}`]);
  const ref = git(cfg, ["rev-parse", "HEAD"]);

  let pushed = false;
  if (cfg.repoUrl) {
    try {
      git(cfg, ["push", "-q", "origin", `HEAD:${branchOf(cfg)}`]);
      pushed = true;
    } catch (e) {
      warning = warning ?? `anchor committed locally but not pushed: ${(e as Error).message}`;
    }
  }
  return { ref, seq: head.seq, head_hash: head.hash, pushed, warning };
}

/** Anchor the current head of a recorded session (reads the last record from disk). */
export function anchorSession(cfg: AnchorConfig, dataDir: string, sessionId: string): AnchorResult {
  const records = readRecords(dataDir, sessionId);
  const last: BlackBoxRecord | undefined = records[records.length - 1];
  if (!last) throw new Error(`session ${sessionId} has no records to anchor`);
  return anchorHead(cfg, { sessionId, seq: last.seq, hash: last.hash });
}

/** Every anchored head for a session, oldest first. Fetches from the remote first (best effort). */
export function readAnchors(cfg: AnchorConfig, sessionId: string): AnchorEntry[] {
  if (!existsSync(join(cfg.dir, ".git"))) return [];
  sync(cfg);
  const file = anchorFile(cfg, sessionId);
  if (!existsSync(file)) return [];
  const ref = git(cfg, ["log", "-1", "--format=%H", "--", join("anchors", `${sessionId}.jsonl`)], { allowFail: true }) || null;
  const out: AnchorEntry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { session_id?: string; seq?: number; head_hash?: string };
      if (e.session_id === sessionId && Number.isInteger(e.seq) && isHash(e.head_hash)) {
        out.push({ session_id: sessionId, seq: e.seq as number, head_hash: e.head_hash, ref });
      }
    } catch {
      /* a corrupt line in the anchor repo is ignored; it simply anchors nothing */
    }
  }
  return out;
}

/** The latest anchored head for a session, or null. */
export function latestAnchor(cfg: AnchorConfig, sessionId: string): AnchorEntry | null {
  const all = readAnchors(cfg, sessionId);
  return all.length === 0 ? null : all.reduce((a, b) => (b.seq > a.seq ? b : a));
}

/**
 * Adapter for verifySession({ anchor }). Returns null (not configured) when there is no
 * anchor repo on disk, [] when the repo has nothing for the session.
 */
export function anchorLookup(cfg: AnchorConfig | null): AnchorLookup {
  return (sessionId) => {
    if (!cfg || !existsSync(join(cfg.dir, ".git"))) return null;
    return readAnchors(cfg, sessionId);
  };
}

