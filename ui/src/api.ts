import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  dataDir,
  paths,
  type SessionMeta,
  type VerifyReport,
  type ReplayReport,
} from "@abb/contracts";
import { readRecords, verifySession } from "@abb/chain";
import { decideApproval, listPendingApprovals } from "@abb/proxy";

const root = dataDir();
const port = Number(process.env.UI_API_PORT ?? 4174);

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function metaFor(sessionId: string): SessionMeta | null {
  const file = paths.sessionMetaFile(root, sessionId);
  if (existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as SessionMeta;
    } catch {
      return null;
    }
  }
  const records = readRecords(root, sessionId);
  const genesis = records[0];
  if (!genesis) return null;
  const end = records.find((record) => record.type === "session_end");
  return {
    session_id: sessionId,
    agent_id: genesis.agent_id,
    started_at: genesis.ts,
    ended_at: end?.ts ?? null,
    status: end ? "closed" : "active",
    record_count: records.length,
    head_hash: records[records.length - 1]?.hash ?? null,
  };
}

function sessions(): SessionMeta[] {
  const dir = paths.sessionsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => metaFor(entry.name))
    .filter((meta): meta is SessionMeta => meta !== null)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
}

function replayReports(sessionId?: string): ReplayReport[] {
  const dir = paths.replaysDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      try {
        return JSON.parse(readFileSync(paths.replayReportFile(root, entry.name), "utf8")) as ReplayReport;
      } catch {
        return null;
      }
    })
    .filter((report): report is ReplayReport => report !== null)
    .filter((report) => !sessionId || report.session_id === sessionId)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
}

async function bodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) text += chunk;
  if (!text) return {};
  const value = JSON.parse(text);
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

const server = createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const parts = url.pathname.split("/").filter(Boolean);

  try {
    if (req.method === "GET" && url.pathname === "/api/sessions") {
      json(res, 200, { sessions: sessions() });
      return;
    }
    if (req.method === "GET" && parts[0] === "api" && parts[1] === "sessions" && parts[2]) {
      const sessionId = decodeURIComponent(parts[2]);
      const records = readRecords(root, sessionId);
      if (records.length === 0) {
        json(res, 404, { error: `session ${sessionId} not found` });
        return;
      }
      const verification: VerifyReport = verifySession({ dataDir: root, sessionId });
      json(res, 200, {
        meta: metaFor(sessionId),
        verification,
        records,
        replays: replayReports(sessionId),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/approvals") {
      json(res, 200, { approvals: listPendingApprovals(root) });
      return;
    }
    if (req.method === "POST" && parts[0] === "api" && parts[1] === "approvals" && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      const body = await bodyJson(req);
      const decision = body.decision;
      if (decision !== "approved" && decision !== "denied") {
        json(res, 400, { error: "decision must be approved or denied" });
        return;
      }
      const request = decideApproval(root, id, decision, {
        decidedBy: typeof body.decided_by === "string" ? body.decided_by : "ui:unknown",
        reason: typeof body.reason === "string" ? body.reason : null,
      });
      json(res, 200, { request });
      return;
    }
    json(res, 404, { error: "not found" });
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Agent Black Box UI API listening on http://localhost:${port}`);
});
