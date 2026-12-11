/**
 * The proxy speaks MCP over stdout, so ANY other output on stdout corrupts the
 * protocol. All logging goes to stderr. Silence with BLACKBOX_QUIET=1.
 */
export function log(message: string): void {
  if (process.env.BLACKBOX_QUIET === "1") return;
  process.stderr.write(`[blackbox] ${message}\n`);
}
