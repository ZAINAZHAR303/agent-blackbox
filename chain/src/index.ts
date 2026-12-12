/**
 * @abb/chain
 * Owner: B: Integrity + Guard
 *
 * Canonical JSON (RFC 8785), SHA-256 hashing, Ed25519 keys and signing, chain append and verify.
 */
export const PACKAGE = "@abb/chain";

export { canonicalJson } from "./canonical.js";
export { sha256, hashJson, hashRecord, digestBytes } from "./hash.js";
export {
  generateKeypair,
  writeKeypair,
  loadKeypair,
  ensureKeypair,
  readTrustedPublicKey,
  encodePublicKey,
  decodePublicKey,
  signHash,
  verifyHashSignature,
  type Keypair,
} from "./keys.js";
export { ChainWriter } from "./writer.js";
export { readRawLines, readRecords, type RawLine } from "./reader.js";
export {
  verifySession,
  diffToolDefinitions,
  type VerifyOptions,
  type AnchorEntry,
  type AnchorLookup,
} from "./verify.js";
