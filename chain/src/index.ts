/**
 * @abb/chain
 * Owner: B: Integrity + Guard
 *
 * Canonical JSON (RFC 8785), SHA-256 hashing, Ed25519 keys and signing, chain append and verify.
 *
 * Build list:
 *  - [ ] canonicalJson(value): string
 *  - [ ] hashRecord(unsigned): Hash, signHash(hash, privateKey): Signature
 *  - [ ] ChainWriter: append(unsigned record) -> signed record, fsync per line
 *  - [ ] verifySession(dir): VerifyReport (edit, delete, insert, reorder, unmatched intent)
 *  - [ ] generateKeypair() for `npm run keys`
 */

export const PACKAGE = "@abb/chain";
