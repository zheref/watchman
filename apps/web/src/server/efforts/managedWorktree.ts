import 'server-only';

import { createHash } from 'node:crypto';

export function managedWorktreeContainer(repository: string, selector: string): string {
  const key = createHash('sha256')
    .update(repository.toLowerCase())
    .update('\0')
    .update(selector)
    .digest('hex')
    .slice(0, 16);
  return `almighty-${key}`;
}
