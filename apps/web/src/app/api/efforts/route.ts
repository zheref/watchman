import type { EffortResponse } from '@/lib/efforts';
import { accessErrorResponse, privateJson, requireAuthenticated } from '@/server/efforts/access';
import { getEffortSnapshot } from '@/server/efforts';

export const dynamic = 'force-dynamic';

/** Read-only: Almighty serves effort snapshots and never accepts a mutation. */
export async function GET(request: Request): Promise<Response> {
  try {
    const { canViewPrivate } = requireAuthenticated();
    const parameters = new URL(request.url).searchParams;
    const snapshot = await getEffortSnapshot({
      includeOlder: parameters.get('older') === '1',
      privileged: canViewPrivate,
      progressive: true,
      refresh: parameters.get('refresh') === '1',
    });

    const response: EffortResponse = {
      ...snapshot,
      efforts: snapshot.efforts.map((effort) => {
        if (effort.type !== 'session') return effort;
        const session = { ...effort };
        delete session.path;
        return session;
      }),
      access: { canViewPrivate },
    };
    return privateJson(response);
  } catch (error) {
    return accessErrorResponse(error);
  }
}
