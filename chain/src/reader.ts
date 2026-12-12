import { existsSync, readFileSync } from "node:fs";
import { paths, type BlackBoxRecord } from "@abb/contracts";

export interface RawLine {
  /** 0-based position in the file (equals the expected seq in an intact chain). */
  index: number;
  raw: string;
  /** null when the line is not valid JSON or not an object. */
  record: BlackBoxRecord | null;
  error: string | null;
}

/**
 * Read records.jsonl tolerantly: a truncated or corrupt line becomes an entry with
 * `record: null` instead of throwing, so the verifier can report it.
 */
export function readRawLines(file: string): RawLine[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const out: RawLine[] = [];
  const lines = text.split("\n");
  // A trailing newline produces one empty final element: not a record.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  lines.forEach((raw, index) => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        out.push({ index, raw, record: null, error: "line is not a JSON object" });
      } else {
        out.push({ index, raw, record: parsed as BlackBoxRecord, error: null });
      }
    } catch (e) {
      const last = index === lines.length - 1;
      out.push({
        index,
        raw,
        record: null,
        error: last ? "last line is truncated or corrupt (crash mid-write?)" : `invalid JSON: ${(e as Error).message}`,
      });
    }
  });
  return out;
}

/** Parsed records only (corrupt lines skipped). Use verifySession to find out about those. */
export function readRecords(dataDir: string, sessionId: string): BlackBoxRecord[] {
  return readRawLines(paths.recordsFile(dataDir, sessionId))
    .map((l) => l.record)
    .filter((r): r is BlackBoxRecord => r !== null);
}
