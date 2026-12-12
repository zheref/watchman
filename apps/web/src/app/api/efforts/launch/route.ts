import { controlErrorResponse, privateJson, requireWrite } from '@/server/controls/access';
import { readActionBody } from '@/server/controls/input';
import { launchEffort, parseEffortLaunch } from '@/server/controls/launch';

export async function POST(request: Request): Promise<Response> {
  try {
    requireWrite(request);
    const action = parseEffortLaunch(await readActionBody(request, 1_024));
    return privateJson(await launchEffort(action));
  } catch (error) {
    return controlErrorResponse(error);
  }
}
