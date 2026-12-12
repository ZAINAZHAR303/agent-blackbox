import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callBlackBoxTool } from "@abb/mcp-server";
import { rules, sessionList, sessionView } from "./data.js";
import { PUBLIC_DIR } from "./server.js";

/**
 * Static, read-only copy of the UI for hosting (GitHub Pages, Netlify, any static host):
 * the same page, with every API answer frozen into data/*.json at export time.
 * Verify reports are computed now, so the page shows the integrity as of the export.
 *
 * Only redacted, recorded data goes out: the same view the local UI shows. Review the
 * sessions you export: recorded arguments and results are in it.
 */

export interface ExportOptions {
  dataDir: string;
  outDir: string;
  /** Only these sessions (default: all). */
  sessions?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface ExportResult {
  outDir: string;
  sessions: string[];
  files: number;
}

export async function exportSite(opts: ExportOptions): Promise<ExportResult> {
  const { dataDir, outDir } = opts;
  let files = 0;
  const write = (rel: string, value: unknown) => {
    const file = join(outDir, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    files++;
  };

  const wanted = opts.sessions?.length ? new Set(opts.sessions) : null;
  const list = sessionList(dataDir, 500).filter((s) => !wanted || wanted.has(s.session_id));
  if (wanted) {
    const missing = [...wanted].filter((id) => !list.some((s) => s.session_id === id));
    if (missing.length) throw new Error(`no such session(s): ${missing.join(", ")}`);
  }

  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf8").replace(
    '<meta name="abb-mode" content="live">',
    '<meta name="abb-mode" content="static">',
  );
  write("index.html", html);
  write("app.js", readFileSync(join(PUBLIC_DIR, "app.js"), "utf8"));
  write("style.css", readFileSync(join(PUBLIC_DIR, "style.css"), "utf8"));

  write("data/info.json", { mode: "static", exported_at: new Date().toISOString() });
  write("data/sessions.json", { sessions: list });
  write("data/approvals.json", { approvals: [] });
  const ids = new Set(list.map((s) => s.session_id));
  write("data/rules.json", { rules: rules(dataDir).filter((r) => !r.rule.origin || ids.has(r.rule.origin.split("#")[0]!)) });

  const env = opts.env ?? process.env;
  for (const s of list) {
    write(`data/sessions/${s.session_id}.json`, sessionView(dataDir, s.session_id));
    const verify = await callBlackBoxTool("verify_session", { session_id: s.session_id }, { dataDir, env });
    const text = (verify.content as Array<{ text?: string }>)[0]?.text ?? "{}";
    write(`data/sessions/${s.session_id}/verify.json`, verify.isError ? { error: text } : text);
  }
  return { outDir, sessions: list.map((s) => s.session_id), files };
}
