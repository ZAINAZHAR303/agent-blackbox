import type { KeyObject } from "node:crypto";
import { GENESIS_PREV_HASH, type BlackBoxRecord, type Hash, type UnsignedRecord } from "@abb/contracts";
import { canonicalJson } from "./canonical.js";
import { hashRecord } from "./hash.js";
import { ensureKeypair, signHash } from "./keys.js";

/**
 * Signs and links records. Structurally satisfies the proxy's `ChainSink`
 * (seal / serialize / head / publicKey), so it drops in for TempChain:
 *
 *   new BlackBoxProxy({ ..., chain: ChainWriter.forDataDir(dataDir) })
 *
 * One ChainWriter = one session's chain. Create a fresh one per session.
 */
export class ChainWriter {
  head: Hash = GENESIS_PREV_HASH;

  constructor(
    private readonly privateKey: KeyObject,
    readonly publicKey: string,
  ) {}

  static forDataDir(dataDir: string): ChainWriter {
    const kp = ensureKeypair(dataDir);
    return new ChainWriter(kp.privateKey, kp.publicKeyString);
  }

  /** Fill prev_hash, hash and sig. */
  seal(record: UnsignedRecord): BlackBoxRecord {
    const withPrev = { ...record, prev_hash: this.head };
    const hash = hashRecord(withPrev as BlackBoxRecord);
    const sig = signHash(hash, this.privateKey);
    this.head = hash;
    return { ...withPrev, hash, sig } as unknown as BlackBoxRecord;
  }

  /** One canonical-JSON line, no trailing newline. */
  serialize(record: BlackBoxRecord): string {
    return canonicalJson(record);
  }
}
