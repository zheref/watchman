import 'server-only';

import { currentEffortAccess } from '../../../../../scripts/lan/effort-access';

export { currentEffortAccess };

export class AccessError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Read-only gate: every Efforts read requires an authenticated Watchman connection. */
export function requireAuthenticated() {
  const access = currentEffortAccess();
  if (!access.authenticated) throw new AccessError(401, 'Watchman authentication is required.');
  return access;
}

export function privateJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

export function accessErrorResponse(error: unknown): Response {
  if (error instanceof AccessError) return privateJson({ error: error.message }, error.status);
  return privateJson({ error: 'Watchman could not complete the request.' }, 500);
}
