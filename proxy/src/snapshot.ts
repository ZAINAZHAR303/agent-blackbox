import { existsSync, statSync } from "node:fs";
import { create } from "tar";

/**
 * Workspace snapshot for the genesis record: a gzipped tar of the workspace root,
 * stored as a blob. Replay (Role C) restores it in a fresh sandbox and checks its hash.
 */

export const DEFAULT_EXCLUDES = [".git", "node_modules", ".blackbox"];
/** Snapshots above this size are skipped (genesis then seals snapshot_blob: null). */
export const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;

export interface SnapshotOptions {
  /** Top-level or nested folder/file names to leave out. */
  exclude?: string[];
  maxBytes?: number;
}

export class SnapshotTooLargeError extends Error {}

/** Returns the tar.gz bytes of `root`. Paths inside the archive are relative ("./..."). */
export async function snapshotWorkspace(root: string, opts: SnapshotOptions = {}): Promise<Buffer> {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`workspace root "${root}" is not a folder`);
  }
  const exclude = new Set(opts.exclude ?? DEFAULT_EXCLUDES);
  const maxBytes = opts.maxBytes ?? MAX_SNAPSHOT_BYTES;

  const stream = create(
    {
      gzip: true,
      cwd: root,
      portable: true, // no uid/gid/user names, so snapshots do not leak local account details
      filter: (path) => !path.split(/[\\/]/).some((segment) => exclude.has(segment)),
    },
    ["."],
  );

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as unknown as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new SnapshotTooLargeError(`workspace snapshot exceeds ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
