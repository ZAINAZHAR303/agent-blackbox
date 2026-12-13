import React from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

type SessionMeta = {
  session_id: string;
  agent_id: string;
  started_at: string;
  ended_at: string | null;
  status: "active" | "closed" | "crashed";
  record_count: number;
};

type RecordItem = {
  seq: number;
  type: string;
  ts: string;
  server?: string;
  tool?: string;
  args?: Record<string, unknown>;
  preview?: string | null;
  status?: string;
  decision?: string;
  guard?: { decision: string; rule_id: string | null };
};

type Verification = {
  ok: boolean;
  records_checked: number;
  issues: Array<{ seq: number | null; kind: string; detail: string }>;
};

type Timeline = {
  meta: SessionMeta | null;
  verification: Verification;
  records: RecordItem[];
  replays: Array<{ replay_id: string; verdict: string; runtime: string }>;
};

type Approval = {
  id: string;
  session_id: string;
  intent_seq: number;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  rule_description: string | null;
  expires_at: string;
};

const API = `http://${window.location.hostname}:4174`;

function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  return fetch(`${API}${path}`, init).then(async (response) => {
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    return body as T;
  });
}

function formatTime(value: string): string {
  return new Date(value).toLocaleString();
}

function App(): React.ReactElement {
  const [sessions, setSessions] = React.useState<SessionMeta[]>([]);
  const [selected, setSelected] = React.useState("");
  const [timeline, setTimeline] = React.useState<Timeline | null>(null);
  const [approvals, setApprovals] = React.useState<Approval[]>([]);
  const [error, setError] = React.useState("");

  const loadSessions = React.useCallback(async () => {
    try {
      const body = await fetchJson<{ sessions: SessionMeta[] }>("/api/sessions");
      setSessions(body.sessions);
      if (!selected && body.sessions[0]) setSelected(body.sessions[0].session_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [selected]);

  const loadApprovals = React.useCallback(async () => {
    try {
      setApprovals((await fetchJson<{ approvals: Approval[] }>("/api/approvals")).approvals);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  React.useEffect(() => {
    void loadSessions();
    void loadApprovals();
  }, [loadSessions, loadApprovals]);

  React.useEffect(() => {
    if (!selected) return;
    void fetchJson<Timeline>(`/api/sessions/${encodeURIComponent(selected)}`)
      .then(setTimeline)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [selected]);

  async function decide(id: string, decision: "approved" | "denied") {
    await fetchJson(`/api/approvals/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision, decided_by: "ui:human", reason: null }),
    });
    await loadApprovals();
  }

  return (
    <main>
      <header>
        <h1>Agent Black Box</h1>
        {timeline && (
          <span className={timeline.verification.ok ? "badge good" : "badge bad"}>
            {timeline.verification.ok ? "VERIFIED" : "TAMPERED OR INVALID"}
          </span>
        )}
      </header>

      {error && <div className="error">{error}</div>}

      <section className="layout">
        <aside>
          <h2>Sessions</h2>
          {sessions.map((session) => (
            <button
              key={session.session_id}
              className={selected === session.session_id ? "session selected" : "session"}
              onClick={() => setSelected(session.session_id)}
            >
              <strong>{session.session_id}</strong>
              <span>{session.agent_id}</span>
              <small>{session.record_count} records · {session.status}</small>
            </button>
          ))}
          {!sessions.length && <p>No sessions found.</p>}
        </aside>

        <div className="content">
          {timeline && (
            <>
              <h2>Timeline</h2>
              {timeline.verification.issues.map((issue, index) => (
                <div className="issue" key={`${issue.kind}-${index}`}>
                  [{issue.kind}] #{issue.seq ?? "-"} — {issue.detail}
                </div>
              ))}
              <div className="timeline">
                {timeline.records.map((record) => (
                  <article className={`record ${record.type}`} key={`${record.type}-${record.seq}`}>
                    <div className="seq">#{record.seq}</div>
                    <div>
                      <strong>{record.type}</strong>
                      {record.server && <span className="tool">{record.server}.{record.tool}</span>}
                      {record.guard && <small>guard: {record.guard.decision} ({record.guard.rule_id ?? "allow"})</small>}
                      {record.status && <small>status: {record.status}</small>}
                      {record.preview && <p>{record.preview}</p>}
                      {record.args && <pre>{JSON.stringify(record.args, null, 2)}</pre>}
                      <time>{formatTime(record.ts)}</time>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
        </div>

        <aside>
          <h2>Approvals</h2>
          {approvals.map((approval) => (
            <article className="approval" key={approval.id}>
              <strong>{approval.server}.{approval.tool}</strong>
              <small>{approval.id}</small>
              {approval.rule_description && <p>{approval.rule_description}</p>}
              <pre>{JSON.stringify(approval.args, null, 2)}</pre>
              <div className="actions">
                <button onClick={() => void decide(approval.id, "approved")}>Approve</button>
                <button className="deny" onClick={() => void decide(approval.id, "denied")}>Deny</button>
              </div>
            </article>
          ))}
          {!approvals.length && <p>No pending approvals.</p>}
        </aside>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
