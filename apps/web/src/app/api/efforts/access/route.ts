import { currentEffortAccess, privateJson } from '@/server/efforts/access';

export const dynamic = 'force-dynamic';

export function GET(): Response {
  return privateJson({ authenticated: currentEffortAccess().authenticated });
}
