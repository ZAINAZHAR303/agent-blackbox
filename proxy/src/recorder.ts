import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync, writeSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, hashJson, sha256 } from "@abb/chain";
import {
  GENESIS_PREV_HASH,
  paths,
  type BlackBoxRecord,
  type Hash,
  type SessionMeta,
  type UnsignedRecord,
} from "@abb/contracts";

/**
 * One hashing scheme for the whole project: Role B's RFC 8785 canonical JSON + SHA-256.
 * Used for args_hash, result_hash, blobs and tool definition seals as well as records.
 */
export { canonicalJson, hashJson, sha256 };

/** @deprecated Use canonicalJson. Kept so older imports keep working. */
export const tempCanonicalJson = canonicalJson;

/** The fields a caller provides; the recorder adds v, seq, ts, ids and the chain adds hashes. */
export type RecordFields<R extends BlackBoxRecord> = R extends BlackBoxRecord
  ? Omit<R, "v" | "seq" | "ts" | "session_id" | "agent_id" | "prev_hash" | "hash" | "sig">
  : never;

/** What the proxy needs from a chain implementation. Role B's ChainWriter will satisfy it. */
export interface ChainSink {
  /** Fills prev_hash, hash and sig, then returns the complete record. */
  seal(record: UnsignedRecord): BlackBoxRecord;
  /** Serialises a sealed record to exactly one line (no trailing newline). */
  serialize(record: BlackBoxRecord): string;
  readonly head: Hash;
  /** Sealed in the genesis record: "ed25519:" + base64url(raw 32-byte public key). */
  readonly publicKey: string;
}

/**
 * Hash-linked but UNSIGNED chain. Only for tests and tooling that do not need signatures;
 * the real proxy (run.ts) always uses ChainWriter from @abb/chain.
 */
export class TempChain implements ChainSink {
  head: Hash = GENESIS_PREV_HASH;
  readonly publicKey = "ed25519:UNSIGNED";

  seal(record: UnsignedRecord): BlackBoxRecord {
    const withPrev = { ...record, prev_hash: this.head };
    const hash = hashJson(withPrev);
    this.head = hash;
    return { ...withPrev, hash, sig: "ed25519:UNSIGNED" } as unknown as BlackBoxRecord;
  }

  serialize(record: BlackBoxRecord): string {
    return canonicalJson(record);
  }
}

/**
 * Append-only writer for one session. Every append is written and fsync'ed before
 * it returns, which is what makes intent records write-ahead.
 * Calls are synchronous, so concurrent tool calls can never interleave a line.
 */
export class SessionRecorder {
  private fd: number | null;
  private nextSeq = 0;
  private recordCount = 0;
  private lastRecord: BlackBoxRecord | null = null;
  readonly startedAt = new Date().toISOString();
  /** Called after each record is safely on disk (used for automatic anchoring). Must not throw. */
  onAppend: ((record: BlackBoxRecord) => void) | null = null;

  constructor(
    private readonly dataDir: string,
    readonly sessionId: string,
    readonly agentId: string,
    private readonly chain: ChainSink = new TempChain(),
  ) {
    const file = paths.recordsFile(dataDir, sessionId);
    mkdirSync(dirname(file), { recursive: true });
    this.fd = openSync(file, "a");
    this.writeMeta("active", null);
  }

  get seq(): number {
    return this.nextSeq;
  }

  get closed(): boolean {
    return this.fd === null;
  }

  /** Adds v, seq, ts, session_id and agent_id; seals; writes; fsyncs. */
  append<R extends BlackBoxRecord>(fields: RecordFields<R>): R {
    if (this.fd === null) throw new Error(`session ${this.sessionId} is closed`);
    const unsigned = {
      v: 1,
      seq: this.nextSeq,
      ts: new Date().toISOString(),
      session_id: this.sessionId,
      agent_id: this.agentId,
      ...fields,
    } as unknown as UnsignedRecord;
    const record = this.chain.seal(unsigned);
    writeSync(this.fd, this.chain.serialize(record) + "\n");
    fsyncSync(this.fd);
    this.nextSeq += 1;
    this.recordCount += 1;
    this.lastRecord = record;
    this.writeMeta("active", null);
    try {
      this.onAppend?.(record);
    } catch {
      /* observers never break recording */
    }
    return record as R;
  }

  /** The most recent record written, or null before genesis. */
  get last(): BlackBoxRecord | null {
    return this.lastRecord;
  }

  /** Content-addressed blob: the file name is the hash of its bytes. Returns that hash. */
  writeBlob(bytes: Uint8Array | string): Hash {
    const hash = sha256(bytes);
    const file = paths.blobFile(this.dataDir, hash);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    }
    return hash;
  }

  close(status: SessionMeta["status"]): void {
    if (this.fd === null) return;
    fsyncSync(this.fd);
    closeSync(this.fd);
    this.fd = null;
    this.writeMeta(status, new Date().toISOString());
  }

  private writeMeta(status: SessionMeta["status"], endedAt: string | null): void {
    const meta: SessionMeta = {
      session_id: this.sessionId,
      agent_id: this.agentId,
      started_at: this.startedAt,
      ended_at: endedAt,
      status,
      record_count: this.recordCount,
      head_hash: this.recordCount > 0 ? this.chain.head : null,
    };
    writeFileSync(paths.sessionMetaFile(this.dataDir, this.sessionId), JSON.stringify(meta, null, 2) + "\n");
  }
}
