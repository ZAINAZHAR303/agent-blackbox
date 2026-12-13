import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { approvalBlocker, approveRule, loadPolicyIfExists, savePolicy } from "@abb/guard";
import { assertSessionId, callBlackBoxTool } from "@abb/mcp-server";
import { decideApproval } from "@abb/proxy";
import { pendingApprovals, policyFileOf, rules, sessionList, sessionView } from "./data.js";

/**
 * The timeline UI server: one static page plus a small JSON API over the data dir.
 *
 *   GET  /api/info                          mode (live or read-only)
 *   GET  /api/sessions                      session list
 *   GET  /api/sessions/<id>                 timeline + review + latest replay + proposals
 *   GET  /api/sessions/<id>/verify          integrity report (hashes, signatures, links, anchor)
 *   GET  /api/rules                         guard rules and their proofs
 *   GET  /api/approvals                     calls paused for a human
 *   POST /api/sessions/<id>/replay          reproduce in a sandbox (20-60 s)
 *   POST /api/sessions/<id>/guard {seq}     draft a rule from a step + run the proof
 *   POST /api/rules/<id>/approve {by}       a named human makes a proven rule live
 *   POST /api/approvals/<id> {decision,by}  approve or deny a paused call
 *
 * Local only: it binds to 127.0.0.1, refuses other Host headers (DNS rebinding) and
 * needs a custom header on every POST (no cross-site form posts). --read-only drops
 * every POST. --hosted (a public demo behind an HTTPS proxy) is read-only, listens on
 * 0.0.0.0 and accepts any Host header.
 */

export const DEFAULT_UI_PORT = 7420;
export const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
export const STATIC_FILES: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/style.css": "style.css",
};
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
};

export interface UiServerOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  readOnly?: boolean;
  /**
   * Public demo behind a host's HTTPS proxy (e.g. a BoxLite tunnel): always read-only
   * (no POST at all), and any Host header is accepted, since the proxy's name is not
   * known in advance and nothing on the page can change state. Only for data you mean
   * to publish.
   */
  hosted?: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const APPROVAL_ID_RE = /^[A-Za-z0-9_]{1,64}[-#]\d{1,9}$/;
const NAME_RE =/^[\p{L}\p{N} ._@'-]{1,64}$/u;

function humanName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!NAME_RE.test(name)) throw new HttpError(400, "a named human is required (letters, digits, spaces, . _ @ ' -; up to 64 characters)");
  return name;
}

function send(res: ServerResponse, status: number, body: string, type: string) {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), "application/json; charset=utf-8");

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

/** MCP tool result -> JSON value, or an HttpError with the tool's message. */
function toolJson(result: Awaited<ReturnType<typeof callBlackBoxTool>>): unknown {
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  if (result.isError) throw new HttpError(422, text);
  return JSON.parse(text) as unknown;
}

export function createUiHandler(opts: UiServerOptions) {
  const { dataDir } = opts;
  const hosted = opts.hosted === true;
  const readOnly = hosted || opts.readOnly === true;
  const toolOpts = { dataDir, env: opts.env ?? process.env };

  async function api(method: string, parts: string[], req: IncomingMessage): Promise<unknown> {
    const [a, b, c] = parts;
    if (method === "GET") {
      if (a === "info" && !b) return { mode: hosted ? "hosted" : readOnly ? "read-only" : "live" };
      if (a === "sessions" && !b) return { sessions: sessionList(dataDir) };
      if (a === "sessions" && b && !c) return sessionView(dataDir, assertSessionId(b));
      if (a === "sessions" && b && c === "verify") return toolJson(await callBlackBoxTool("verify_session", { session_id: b }, toolOpts));
      if (a === "rules" && !b) return { rules: rules(dataDir) };
      if (a === "approvals" && !b) return { approvals: pendingApprovals(dataDir) };
      throw new HttpError(404, "not found");
    }
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    if (readOnly) throw new HttpError(403, "this UI is read-only");
    if (req.headers["x-abb-ui"] !== "1") throw new HttpError(403, "missing x-abb-ui header");
    const body = await readBody(req);

    if (a === "sessions" && b && c === "replay") {
      return toolJson(await callBlackBoxTool("replay_session", { session_id: assertSessionId(b) }, toolOpts));
    }
    if (a === "sessions" && b && c === "guard") {
      return toolJson(await callBlackBoxTool("propose_guard", { session_id: assertSessionId(b), seq: Number(body.seq) }, toolOpts));
    }
    if (a === "rules" && b && c === "approve") {
      if (!RULE_ID_RE.test(b)) throw new HttpError(400, "not a valid rule id");
      const by = humanName(body.by);
      // Check the very rule object that will be approved and saved.
      const file = policyFileOf(dataDir);
      const policy = loadPolicyIfExists(file);
      const current = policy.rules.find((r) => r.id === b);
      if (!current) throw new HttpError(404, `no rule "${b}"`);
      const blocker = approvalBlocker(dataDir, current);
      if (blocker) throw new HttpError(409, blocker);
      const rule = approveRule(policy, b, by);
      savePolicy(file, policy);
      return { rule, next_step: `Approved by ${by}. The proxy enforces it from the next session.` };
    }
    if (a === "approvals" && b && !c) {
      if (!APPROVAL_ID_RE.test(b)) throw new HttpError(400, "not a valid approval id");
      const decision = body.decision;
      if (decision !== "approved" && decision !== "denied") throw new HttpError(400, 'decision must be "approved" or "denied"');
      const by = humanName(body.by);
      const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
      const request = decideApproval(dataDir, b, decision, { decidedBy: `ui:${by}`, reason });
      return { request, decision, decided_by: `ui:${by}` };
    }
    throw new HttpError(404, "not found");
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
      if (!hosted && !LOCAL_HOSTS.has(host)) throw new HttpError(403, "the Black Box UI only answers on localhost");
      const url = new URL(req.url ?? "/", "http://localhost");
      const file = STATIC_FILES[url.pathname];
      if (file && req.method === "GET") {
        const ext = file.split(".").pop()!;
        send(res, 200, readFileSync(PUBLIC_DIR + file, "utf8"), TYPES[ext]!);
        return;
      }
      if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "not found");
      const parts = url.pathname.slice(5).split("/").filter(Boolean).map(decodeURIComponent);
      json(res, 200, await api(req.method ?? "GET", parts, req));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : /not a valid session id|not found/.test((err as Error).message) ? 404 : 500;
      json(res, status, { error: (err as Error).message });
    }
  };
}

export function startUiServer(opts: UiServerOptions & { port?: number; host?: string }): Promise<{ server: Server; url: string }> {
  const handle = createUiHandler(opts);
  const server = createServer((req, res) => void handle(req, res));
  // Replays can take a minute: keep the socket open for them.
  server.requestTimeout = 5 * 60_000;
  // Hosted mode listens on every interface so the host's proxy can reach it.
  const host = opts.host ?? (opts.hosted ? "0.0.0.0" : "127.0.0.1");
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULT_UI_PORT, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      resolve({ server, url: `http://${host === "127.0.0.1" ? "localhost" : host}:${port}` });
    });
  });
}
