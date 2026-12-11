/**
 * @abb/replay
 * Owner: C: Replay + Sandcovery
 *
 * Hybrid replay: restore the genesis snapshot in a fresh sandbox, re-run local tools, serve external ones from the cassette, report divergence.
 *
 * Build list:
 *  - [ ] Sandbox interface: create, exec, writeFile, readFile, destroy
 *  - [ ] DockerSandbox (now) and SandcoverySandbox (when the key arrives), chosen by SANDBOX_PROVIDER
 *  - [ ] restoreSnapshot(blob) + hash check
 *  - [ ] replaySession(sessionId): ReplayReport
 */

export const PACKAGE = "@abb/replay";
