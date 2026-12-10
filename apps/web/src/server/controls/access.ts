import 'server-only';

import { currentEffortAccess } from '../../../../../scripts/lan/effort-access';

export { currentEffortAccess };

export class ControlError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function requireAuthenticated() {
  const access = currentEffortAccess();
  if (!access.authenticated) throw new ControlError(401, 'Watchman authentication is required.');
  return access;
}

export function requireWrite(request: Request): void {
  const access = requireAuthenticated();
  if (!access.canWrite || !access.origin) {
    throw new ControlError(403, 'Actions require an authenticated localhost connection.');
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (
    request.headers.get('origin') !== access.origin ||
    (fetchSite !== null && fetchSite !== 'same-origin')
  ) {
    throw new ControlError(403, 'Actions require the same origin.');
  }
}

export function privateJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

export function controlErrorResponse(error: unknown): Response {
  if (error instanceof ControlError) return privateJson({ error: error.message }, error.status);
  return privateJson({ error: 'Watchman could not complete the request.' }, 500);
}
