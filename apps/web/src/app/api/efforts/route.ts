import type { EffortResponse } from '@/lib/controls';
import { controlErrorResponse, privateJson, requireAuthenticated } from '@/server/controls/access';
import { codeWriteConfigured } from '@/server/controls/code-write';
import { managedRunRows } from '@/server/controls/runs';
import { getEffortSnapshot } from '@/server/efforts';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  try {
    const { canWrite, canViewPrivate } = requireAuthenticated();
    const parameters = new URL(request.url).searchParams;
    const includeOlder = parameters.get('older') === '1';
    const snapshot = await getEffortSnapshot({
      includeOlder,
      privileged: canViewPrivate,
      progressive: true,
      refresh: parameters.get('refresh') === '1',
    });

    const response: EffortResponse = {
      ...snapshot,
      efforts: [...managedRunRows(canViewPrivate, includeOlder), ...snapshot.efforts],
      access: { canWrite, canViewPrivate, canWriteCode: canWrite && codeWriteConfigured() },
    };
    return privateJson(response);
  } catch (error) {
    return controlErrorResponse(error);
  }
}
