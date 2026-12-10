import { controlErrorResponse, privateJson, requireWrite } from '@/server/controls/access';
import { executeAction } from '@/server/controls/actions';
import { readAction } from '@/server/controls/input';

export async function POST(request: Request): Promise<Response> {
  try {
    requireWrite(request);
    const action = await readAction(request);
    return privateJson(await executeAction(action));
  } catch (error) {
    return controlErrorResponse(error);
  }
}
