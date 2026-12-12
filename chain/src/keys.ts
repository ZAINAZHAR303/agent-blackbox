import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { paths, type Hash, type Signature } from "@abb/contracts";
import { digestBytes } from "./hash.js";

const PUB_PREFIX = "ed25519:";

export interface Keypair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** "ed25519:" + base64url(raw 32 bytes): the form sealed in genesis. */
  publicKeyString: string;
}

/** KeyObject -> "ed25519:" + base64url(raw public key). */
export function encodePublicKey(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) throw new Error("not an Ed25519 public key");
  return PUB_PREFIX + jwk.x;
}

/** Inverse of encodePublicKey. Throws on anything that is not a valid Ed25519 public key. */
export function decodePublicKey(text: string): KeyObject {
  if (!text.startsWith(PUB_PREFIX)) throw new Error("public key must start with ed25519:");
  const x = text.slice(PUB_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(x)) throw new Error("public key is not 32 base64url bytes");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
}

export function generateKeypair(): Keypair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKey, publicKeyString: encodePublicKey(publicKey) };
}

/** Sign the raw digest bytes of a record hash. */
export function signHash(hash: Hash, privateKey: KeyObject): Signature {
  return `ed25519:${edSign(null, digestBytes(hash), privateKey).toString("base64url")}` as Signature;
}

/** True only if `sig` is a valid Ed25519 signature of `hash` under `publicKey`. Never throws. */
export function verifyHashSignature(hash: Hash, sig: string, publicKey: KeyObject): boolean {
  try {
    if (typeof sig !== "string" || !sig.startsWith("ed25519:")) return false;
    const bytes = Buffer.from(sig.slice("ed25519:".length), "base64url");
    return edVerify(null, digestBytes(hash), publicKey, bytes);
  } catch {
    return false;
  }
}

/**
 * Create the proxy keypair under <dataDir>/keys. The private key file is written
 * with mode 0600 and must never be committed or mounted into a sandbox.
 * Refuses to overwrite an existing key unless `force` is true.
 */
export function writeKeypair(dataDir: string, opts: { force?: boolean } = {}): Keypair {
  const priv = paths.privateKeyFile(dataDir);
  if (existsSync(priv) && !opts.force) {
    throw new Error(`a signing key already exists at ${priv}. Refusing to overwrite (it would orphan every past session).`);
  }
  const kp = generateKeypair();
  mkdirSync(paths.keysDir(dataDir), { recursive: true });
  writeFileSync(priv, kp.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  chmodSync(priv, 0o600);
  writeFileSync(paths.publicKeyFile(dataDir), kp.publicKeyString + "\n");
  return kp;
}

export function loadKeypair(dataDir: string): Keypair {
  const priv = paths.privateKeyFile(dataDir);
  if (!existsSync(priv)) throw new Error(`no signing key at ${priv}. Run: npm run keys`);
  const privateKey = createPrivateKey(readFileSync(priv));
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey, publicKeyString: encodePublicKey(publicKey) };
}

/** Load the key, creating it on first use. */
export function ensureKeypair(dataDir: string): Keypair {
  return existsSync(paths.privateKeyFile(dataDir)) ? loadKeypair(dataDir) : writeKeypair(dataDir);
}

/** The trusted public key from <dataDir>/keys/proxy.ed25519.pub, or null if absent. */
export function readTrustedPublicKey(dataDir: string): string | null {
  const file = paths.publicKeyFile(dataDir);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}
