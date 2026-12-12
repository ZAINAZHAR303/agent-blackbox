/** `npm run keys`: create the proxy Ed25519 keypair under BLACKBOX_DATA_DIR. */
import { dataDir } from "@abb/contracts";
import { writeKeypair } from "./keys.js";

const force = process.argv.includes("--force");
try {
  const kp = writeKeypair(dataDir(), { force });
  process.stdout.write(`Created proxy keypair in ${dataDir()}/keys\nPublic key: ${kp.publicKeyString}\n`);
  process.stdout.write("The .key file is PRIVATE: never commit it or mount it into a sandbox.\n");
} catch (e) {
  process.stderr.write(`keys: ${(e as Error).message}\n`);
  process.exit(1);
}
