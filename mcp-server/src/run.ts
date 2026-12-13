import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dataDir } from "@abb/contracts";
import { createBlackBoxServer } from "./server.js";

/** Serves the Black Box MCP tools over stdio until the client disconnects. */
export async function runBlackBoxMcp(root: string = dataDir()): Promise<void> {
  const server = createBlackBoxServer({ dataDir: root });
  await server.connect(new StdioServerTransport());
}
