import 'server-only';

import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export async function checkoutGeneration(
  tree: { path: string; branch?: string; head: string },
  primary = false,
): Promise<string | undefined> {
  const { path, branch, head } = tree;
  if (!isAbsolute(path)) return undefined;
  try {
    if ((await realpath(path)) !== path) return undefined;
    const marker = await lstat(join(path, '.git'), { bigint: true });
    if (!(marker.isDirectory() || (!primary && marker.isFile())) || marker.birthtimeNs <= BigInt(0))
      return undefined;
    const ref = branch === undefined ? 'detached:' + head : 'branch:' + branch;
    return createHash('sha256')
      .update([path, marker.dev, marker.ino, marker.birthtimeNs, ref].join('\0'))
      .digest('hex');
  } catch {
    return undefined;
  }
}
