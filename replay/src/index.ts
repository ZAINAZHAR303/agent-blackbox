/**
 * @abb/replay
 * Owner: C: Replay + Sandcovery (built by A while C was unavailable)
 *
 * Hybrid replay: restore the genesis snapshot in a fresh sandbox, re-run local tools,
 * serve external ones from the cassette, report divergence.
 *
 * Build list:
 *  - [x] Sandbox interface: create, exec, uploadFile, destroy
 *  - [x] DockerSandbox (local) and SandcoverySandbox (cloud), chosen by SANDBOX_PROVIDER
 *  - [x] restore snapshot + hash check inside the sandbox
 *  - [x] replaySession(): ReplayReport, saved to replays/<id>/report.json
 */
import { DockerProvider } from "./docker.js";
import { SandcoveryProvider } from "./sandcovery.js";
import type { SandboxProvider } from "./sandbox.js";

export const PACKAGE = "@abb/replay";

export { replaySession, type ReplayOptions, type ReplayRun } from "./replay.js";
export { DEFAULT_ADAPTERS, shellRunCommand, type ToolAdapter } from "./adapters.js";
export { DockerProvider, DockerSandbox, dockerAvailable } from "./docker.js";
export { SandcoveryProvider, SandcoverySandbox } from "./sandcovery.js";
export { WORKSPACE, shellQuote, type CreateSandboxOptions, type ExecOptions, type ExecResult, type Sandbox, type SandboxProvider } from "./sandbox.js";

/** SANDBOX_PROVIDER=docker (default) | sandcovery. */
export function providerFromEnv(env: NodeJS.ProcessEnv = process.env, override?: string): SandboxProvider {
  const name = (override?.trim() || env.SANDBOX_PROVIDER?.trim() || "docker").toLowerCase();
  if (name === "sandcovery") {
    return new SandcoveryProvider({
      apiKey: env.SANDCOVERY_API_KEY?.trim() ?? "",
      slug: env.SANDCOVERY_SLUG?.trim() || "sandcovery/2x4:cheapest",
    });
  }
  if (name === "docker") return new DockerProvider(env.REPLAY_DOCKER_IMAGE?.trim() || "python:3.12-slim");
  throw new Error(`SANDBOX_PROVIDER must be "docker" or "sandcovery", not "${name}"`);
}

export function replayTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.REPLAY_TTL_SECONDS);
  return Number.isFinite(n) && n >= 60 ? n : 1800;
}
