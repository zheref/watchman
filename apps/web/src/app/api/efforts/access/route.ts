import { currentEffortAccess, privateJson } from '@/server/controls/access';

export const dynamic = 'force-dynamic';

export function GET(): Response {
  return privateJson({ authenticated: currentEffortAccess().authenticated });
}
