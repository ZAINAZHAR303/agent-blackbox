import { createHash } from "node:crypto";
import { isHash, type BlackBoxRecord, type Hash } from "@abb/contracts";
import { canonicalJson } from "./canonical.js";

export function sha256(data: string | Uint8Array): Hash {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

/** Hash of the canonical JSON of any value (used for args_hash, result_hash, tool definitions). */
export function hashJson(value: unknown): Hash {
  return sha256(canonicalJson(value));
}

/** hash = sha256(canonicalJson(record without `hash` and `sig`)). prev_hash is part of the record. */
export function hashRecord(record: Omit<BlackBoxRecord, "hash" | "sig"> | BlackBoxRecord): Hash {
  const { hash: _hash, sig: _sig, ...rest } = record as Record<string, unknown>;
  return hashJson(rest);
}

/** The raw 32 digest bytes of a "sha256:<hex>" string. This is what gets signed. */
export function digestBytes(hash: Hash): Buffer {
  if (!isHash(hash)) throw new Error(`not a sha256 hash: ${String(hash)}`);
  return Buffer.from(hash.slice("sha256:".length), "hex");
}
