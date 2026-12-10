import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv4, type AddressInfo } from 'node:net';
import { withAuthenticatedEffortAccess } from './effort-access.ts';
import { createBasicAuthVerifier, validateCredential } from './auth.ts';
import { isAllowedLanClient, isLoopbackHost, normalizeClientIp } from './network.ts';
import { createAuthRateLimiter, type RateLimiterOptions } from './rate-limit.ts';
import { computeSnapshotFingerprint } from './snapshot-fingerprint.ts';

export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** Internal Next.js headers that untrusted clients must never supply directly. */
const STRIPPED_CLIENT_HEADERS = [
  'authorization',
  'x-prerender-revalidate',
  'x-prerender-revalidate-if-generated',
  'x-next-revalidated-tags',
  'x-next-revalidate-tag-token',
  'x-matched-path',
  'x-middleware-subrequest',
  'x-invoke-path',
  'x-invoke-query',
] as const;

export class LanBindRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LanBindRefusedError';
  }
}

export interface LanRequestHandlerOptions {
  locked: boolean;
  user?: string;
  password?: string;
  snapshotDir?: string;
  revalidateToken?: string;
  revalidatableRoutes?: ReadonlySet<string>;
  delegate: RequestHandler;
  rateLimitOptions?: RateLimiterOptions;
  log?: (line: string) => void;
}

/** Privilege is reserved for direct connections to the actual loopback listener. */
function directLoopbackOrigin(req: IncomingMessage, clientIp: string): string | null {
  const localIp = normalizeClientIp(req.socket.localAddress);
  const host = req.headers.host?.toLowerCase();
  const port = req.socket.localPort;
  if (!host || !port || !isLoopbackHost(clientIp) || !isLoopbackHost(localIp)) return null;
  if (
    Object.keys(req.headers).some(
      (key) => key === 'forwarded' || key === 'via' || key.startsWith('x-forwarded-'),
    )
  )
    return null;

  for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
    if (host === hostname + ':' + port || (port === 80 && host === hostname)) {
      return 'http://' + hostname + (port === 80 ? '' : ':' + port);
    }
  }
  return null;
}

function normalizePathname(rawUrl: string | undefined): string {
  const pathOnly = (rawUrl ?? '/').split('?')[0] ?? '/';
  if (pathOnly === '/index.rsc') return '/';
  const withoutRsc = pathOnly.endsWith('.rsc') ? pathOnly.slice(0, -4) : pathOnly;
  if (withoutRsc.length > 1 && withoutRsc.endsWith('/')) {
    return withoutRsc.replace(/\/+$/, '');
  }
  return withoutRsc || '/';
}

function applySecurityHeaders(res: ServerResponse, isStaticAsset: boolean): void {
  const cacheControl = isStaticAsset ? 'private, no-cache' : 'private, no-store';
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendPlain(
  res: ServerResponse,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * Intercepts setHeader/writeHead on `res` so downstream Next.js `s-maxage` headers never override
 * the authenticated server's `private` cache-control and security headers.
 */
function guardResponseHeaders(res: ServerResponse, isStaticAsset: boolean): void {
  const enforcedCacheControl = isStaticAsset ? 'private, no-cache' : 'private, no-store';
  const origSetHeader = res.setHeader.bind(res);
  const origWriteHead = res.writeHead.bind(res);

  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() === 'cache-control') {
      return origSetHeader('Cache-Control', enforcedCacheControl);
    }
    return origSetHeader(name, value);
  }) as ServerResponse['setHeader'];

  res.writeHead = ((
    statusCode: number,
    statusMessageOrHeaders?: unknown,
    maybeHeaders?: unknown,
  ) => {
    applySecurityHeaders(res, isStaticAsset);
    const scrub = (hdrs: unknown): unknown => {
      if (!hdrs || typeof hdrs !== 'object' || Array.isArray(hdrs)) return hdrs;
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(hdrs as Record<string, unknown>)) {
        if (k.toLowerCase() !== 'cache-control') copy[k] = v;
      }
      copy['Cache-Control'] = enforcedCacheControl;
      copy['X-Content-Type-Options'] = 'nosniff';
      copy['X-Frame-Options'] = 'DENY';
      copy['Referrer-Policy'] = 'no-referrer';
      return copy;
    };
    if (typeof statusMessageOrHeaders === 'string') {
      if (maybeHeaders !== undefined) {
        return origWriteHead(statusCode, statusMessageOrHeaders, scrub(maybeHeaders) as never);
      }
      return origWriteHead(statusCode, statusMessageOrHeaders);
    }
    if (statusMessageOrHeaders !== undefined) {
      return origWriteHead(statusCode, scrub(statusMessageOrHeaders) as never);
    }
    return origWriteHead(statusCode);
  }) as ServerResponse['writeHead'];
}

/**
 * Builds the fail-closed HTTP request handler that enforces client-IP allowlisting, constant-time
 * HTTP Basic Auth, per-IP failure rate-limiting, header sanitization, and instant snapshot
 * revalidation BEFORE delegating any request to Next.js.
 */
export function createLanRequestHandler(options: LanRequestHandlerOptions): RequestHandler {
  const log = options.log ?? (() => {});

  if (options.locked) {
    return (_req, res) => {
      sendPlain(
        res,
        503,
        'Watchman LAN is locked: set WATCHMAN_LAN_PASSWORD (12+ chars) in ~/.config/watchman/lan.env and run npm run lan:start.\n',
      );
    };
  }

  const credCheck = validateCredential(options.user, options.password);
  if (!credCheck.ok) {
    throw new LanBindRefusedError(`Refusing to create unlocked handler: ${credCheck.reason}`);
  }

  const verifyAuth = createBasicAuthVerifier(options.user!, options.password!);
  const rateLimiter = createAuthRateLimiter(options.rateLimitOptions);
  const renderedByRoute = new Map<string, string>();
  const revalidatable = options.revalidatableRoutes ?? new Set<string>();

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const clientIp = normalizeClientIp(req.socket?.remoteAddress);
    if (!isAllowedLanClient(clientIp)) {
      log('lan: refused non-LAN client');
      sendPlain(res, 403, 'Forbidden: local network clients only.\n');
      return;
    }

    const limit = rateLimiter.check(clientIp);
    if (!limit.allowed) {
      sendPlain(res, 429, 'Too many failed authentication attempts. Try again later.\n', {
        'Retry-After': String(limit.retryAfterSeconds),
      });
      return;
    }

    const rawAuth = req.headers.authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (!authHeader) {
      sendPlain(res, 401, 'Authentication required.\n', {
        'WWW-Authenticate': 'Basic realm="Watchman", charset="UTF-8"',
      });
      return;
    }

    if (!verifyAuth(authHeader)) {
      log('lan: auth rejected');
      const outcome = await rateLimiter.recordFailure(clientIp);
      if (outcome.blocked) {
        sendPlain(res, 429, 'Too many failed authentication attempts. Try again later.\n', {
          'Retry-After': String(outcome.retryAfterSeconds),
        });
        return;
      }
      sendPlain(res, 401, 'Authentication required.\n', {
        'WWW-Authenticate': 'Basic realm="Watchman", charset="UTF-8"',
      });
      return;
    }

    rateLimiter.recordSuccess(clientIp);

    // Strip untrusted internal Next.js headers before delegating.
    for (const hdr of STRIPPED_CLIENT_HEADERS) {
      delete req.headers[hdr];
    }

    const pathname = normalizePathname(req.url);
    const isStaticAsset = pathname.startsWith('/_next/static/');
    let pendingFingerprint: { route: string; fp: string } | null = null;

    if (options.revalidateToken && revalidatable.has(pathname)) {
      const fp = await computeSnapshotFingerprint(options.snapshotDir);
      if (renderedByRoute.get(pathname) !== fp) {
        req.headers['x-prerender-revalidate'] = options.revalidateToken;
        pendingFingerprint = { route: pathname, fp };
      }
    }

    guardResponseHeaders(res, isStaticAsset);
    applySecurityHeaders(res, isStaticAsset);

    if (pendingFingerprint) {
      const captured = pendingFingerprint;
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          renderedByRoute.set(captured.route, captured.fp);
        }
      });
    }

    await withAuthenticatedEffortAccess(directLoopbackOrigin(req, clientIp), () =>
      options.delegate(req, res),
    );
  };
}

export interface LanServerConfig {
  host: string;
  port: number;
  user: string | undefined;
  password: string | undefined;
  snapshotDir?: string;
  /**
   * When true (LaunchAgent mode), an invalid/placeholder credential keeps the daemon alive in
   * locked mode bound strictly to 127.0.0.1 serving 503 with Next.js never initialized.
   * When false, an invalid credential on a non-loopback host throws LanBindRefusedError.
   */
  lockedOnLoopback: boolean;
  revalidateToken?: string;
  revalidatableRoutes?: ReadonlySet<string>;
  rateLimitOptions?: RateLimiterOptions;
  prepareHandler: () => Promise<RequestHandler>;
  log?: (line: string) => void;
}

export interface RunningLanServer {
  server: Server;
  locked: boolean;
  boundHost: string;
  boundPort: number;
  close: () => Promise<void>;
}

/**
 * Starts the HTTP server AFTER validating credentials and wiring the fail-closed auth handler.
 * Never binds a non-loopback address without a valid credential.
 */
export async function createLanServer(config: LanServerConfig): Promise<RunningLanServer> {
  const log = config.log ?? (() => {});
  const cred = validateCredential(config.user, config.password);

  let locked = false;
  let bindHost = config.host;
  let delegate: RequestHandler;

  if (!cred.ok) {
    if (!config.lockedOnLoopback && !isLoopbackHost(config.host)) {
      throw new LanBindRefusedError(
        `Refusing to bind ${config.host}:${config.port} without a valid password (${cred.reason}).`,
      );
    }
    locked = true;
    bindHost = '127.0.0.1';
    delegate = () => {
      throw new Error('delegate must never run in locked mode');
    };
    log(`lan: locked (${cred.state}); binding loopback only (${bindHost}:${config.port})`);
  } else {
    delegate = await config.prepareHandler();
  }

  const handler = createLanRequestHandler({
    locked,
    user: config.user,
    password: config.password,
    snapshotDir: config.snapshotDir,
    revalidateToken: config.revalidateToken,
    revalidatableRoutes: config.revalidatableRoutes,
    rateLimitOptions: config.rateLimitOptions,
    delegate,
    log,
  });

  const makeServer = () =>
    createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch(() => {
        if (!res.headersSent) {
          sendPlain(res, 500, 'Internal server error.\n');
        } else {
          res.end();
        }
      });
    });

  const listen = (server: Server, host: string, port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  const closeServer = (server: Server) =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  const server = makeServer();
  await listen(server, bindHost, config.port);
  const { port: boundPort, address: boundHost } = server.address() as AddressInfo;
  const listeners = [server];
  // An explicit private IPv4 bind does not cover localhost. Share the same auth
  // handler and rate limiter without opening a wildcard listener.
  if (!locked && isIPv4(boundHost) && !isLoopbackHost(boundHost) && isAllowedLanClient(boundHost)) {
    const local = makeServer();
    try {
      await listen(local, '127.0.0.1', boundPort);
      listeners.push(local);
    } catch (error) {
      await closeServer(server);
      throw error;
    }
  }
  log(`lan: listening on ${boundHost}:${boundPort} (${locked ? 'locked' : 'authenticated'})`);
  return {
    server,
    locked,
    boundHost,
    boundPort,
    close: async () => {
      await Promise.all(listeners.map(closeServer));
    },
  };
}
