import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const SNAPSHOT_FILE_RE = /^(?:snapshot-.+\.json|snapshot\.json)$/;

/**
 * Computes a cheap metadata-only fingerprint of the snapshot files in `snapshotDir` (filenames,
 * byte sizes, and mtimes — never reading file contents and never embedding the directory path).
 * Used by the LAN wrapper to trigger Next.js on-demand revalidation immediately when a new
 * snapshot arrives or the directory becomes unavailable.
 */
export async function computeSnapshotFingerprint(snapshotDir: string | undefined): Promise<string> {
  if (!snapshotDir || snapshotDir.trim().length === 0) return 'unset';
  let entries: string[];
  try {
    entries = await readdir(snapshotDir);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return `error:${typeof code === 'string' ? code : 'UNKNOWN'}`;
  }
  const relevant = entries.filter((name) => SNAPSHOT_FILE_RE.test(name)).sort();
  if (relevant.length === 0) return 'empty';

  const parts: string[] = [];
  for (const name of relevant) {
    try {
      const info = await stat(join(snapshotDir, name));
      parts.push(`${name}:${info.size}:${Math.trunc(info.mtimeMs)}`);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      parts.push(`${name}:err:${typeof code === 'string' ? code : 'UNKNOWN'}`);
    }
  }
  return `files:${parts.join('|')}`;
}
