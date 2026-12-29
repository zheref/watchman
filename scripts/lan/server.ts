import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { type AddressInfo } from 'node:net';
import { TLSSocket } from 'node:tls';
import { withAuthenticatedEffortAccess } from './effort-access.ts';
import { createBasicAuthVerifier, validateCredential } from './auth.ts';
import { isAllowedLanClient, isLoopbackHost, normalizeClientIp } from './network.ts';
import { createAuthRateLimiter, type RateLimiterOptions } from './rate-limit.ts';
import { computeSnapshotFingerprint } from './snapshot-fingerprint.ts';
import type { LanTlsOptions } from './tls.ts';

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
  httpsLanHost?: string;
  rateLimitOptions?: RateLimiterOptions;
  log?: (line: string) => void;
}

function isForwardingHeader(name: string): boolean {
  return name === 'forwarded' || name === 'via' || name.startsWith('x-forwarded-');
}

function httpsAuthority(host: string, port: number): string {
  return port === 443 ? host : `${host}:${port}`;
}

/** Privilege is reserved for direct connections to the actual loopback listener. */
function directLoopbackOrigin(req: IncomingMessage, clientIp: string): string | null {
  const localIp = normalizeClientIp(req.socket.localAddress);
  const host = req.headers.host?.toLowerCase();
  const port = req.socket.localPort;
  if (!host || !port || !isLoopbackHost(clientIp) || !isLoopbackHost(localIp)) return null;
  if (Object.keys(req.headers).some(isForwardingHeader)) return null;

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

    const readOnly = req.socket instanceof TLSSocket;
    // Plaintext serves loopback clients only: Basic credentials and dashboard data never cross
    // the network unencrypted. Refused before any challenge, so no browser is prompted to send
    // a password over HTTP.
    if (!readOnly && !isLoopbackHost(clientIp)) {
      log('lan: refused plaintext non-loopback client');
      sendPlain(
        res,
        403,
        'Forbidden: Watchman serves other devices over HTTPS only. Configure WATCHMAN_LAN_TLS_CERT and WATCHMAN_LAN_TLS_KEY.\n',
      );
      return;
    }
    if (readOnly) {
      const authority = httpsAuthority(options.httpsLanHost!, req.socket.localPort!);
      const host = req.headers.host;
      const url = req.url ?? '';
      if (
        (host !== authority && !(req.socket.localPort === 443 && host === `${authority}:443`)) ||
        !url.startsWith('/') ||
        url.startsWith('//') ||
        url.startsWith('/\\')
      ) {
        sendPlain(res, 400, 'Invalid LAN request.\n');
        return;
      }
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

    if (readOnly) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendPlain(res, 405, 'The LAN dashboard is read-only.\n', { Allow: 'GET, HEAD' });
        return;
      }
      for (const header of Object.keys(req.headers)) {
        if (isForwardingHeader(header)) delete req.headers[header];
      }
    }

    // Strip untrusted internal Next.js headers before delegating.
    for (const hdr of STRIPPED_CLIENT_HEADERS) {
      delete req.headers[hdr];
    }

    const pathname = normalizePathname(req.url);
    // The read-only gateway never reaches Next's image optimizer, which writes to disk.
    if (pathname === '/_next/image' || pathname.startsWith('/_next/image/')) {
      sendPlain(res, 404, 'Not found.\n');
      return;
    }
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

    const origin = readOnly ? null : directLoopbackOrigin(req, clientIp);
    await withAuthenticatedEffortAccess(origin, () => options.delegate(req, res));
  };
}

export interface LanServerConfig {
  host: string;
  port: number;
  user: string | undefined;
  password: string | undefined;
  tls?: LanTlsOptions;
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
  tlsPort?: number;
  close: () => Promise<void>;
}

/**
 * Starts the listeners after validating credentials and wiring the authentication gateway.
 * HTTPS mode serves the dashboard on encrypted LAN and direct loopback connections.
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
    httpsLanHost: config.tls ? config.host : undefined,
    delegate,
    log,
  });

  const dispatch: RequestHandler = (req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) {
        sendPlain(res, 500, 'Internal server error.\n');
      } else {
        res.end();
      }
    });
  };

  type Listener = Server | HttpsServer;
  const listeners: Listener[] = [];
  const listen = async (server: Listener, host: string, port: number): Promise<AddressInfo> => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    listeners.push(server);
    return server.address() as AddressInfo;
  };
  const closeServer = (server: Listener, force = false) =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      if (force) server.closeAllConnections();
    });

  try {
    if (config.tls && !locked) {
      const local = await listen(createServer(dispatch), '127.0.0.1', config.port);
      const secure = await listen(
        createHttpsServer({ cert: config.tls.cert, key: config.tls.key }, dispatch),
        config.host,
        config.tls.port,
      );
      const target = `https://${httpsAuthority(config.host, secure.port)}/`;
      const redirect = createServer((req, res) => {
        applySecurityHeaders(res, false);
        if (!isAllowedLanClient(req.socket.remoteAddress)) {
          res.writeHead(403).end();
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD' }).end();
          return;
        }
        if (req.url?.split('?')[0] !== '/') {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(308, { Location: target }).end();
      });
      const bound = await listen(redirect, config.host, local.port);
      log(`lan: listening on http://127.0.0.1:${local.port}/ (authenticated)`);
      log(`lan: listening on ${target} (authenticated, read-only)`);
      log(`lan: listening on http://${bound.address}:${bound.port}/ (HTTPS redirect)`);
      return {
        server: redirect,
        locked,
        boundHost: bound.address,
        boundPort: bound.port,
        tlsPort: secure.port,
        close: async () => {
          await Promise.all(listeners.map((server) => closeServer(server)));
        },
      };
    }

    // Without TLS the dashboard is served over plaintext on loopback only. A configured LAN
    // address is never bound, so neither credentials nor effort data cross the network in clear.
    const plaintextHost = isLoopbackHost(bindHost) ? bindHost : '127.0.0.1';
    if (plaintextHost !== bindHost) {
      log(
        `lan: TLS is not configured; serving loopback only (${plaintextHost}:${config.port}). Set WATCHMAN_LAN_TLS_CERT and WATCHMAN_LAN_TLS_KEY to serve ${config.host} over HTTPS.`,
      );
    }
    const server = createServer(dispatch);
    const { port: boundPort, address: boundHost } = await listen(
      server,
      plaintextHost,
      config.port,
    );
    log(`lan: listening on ${boundHost}:${boundPort} (${locked ? 'locked' : 'authenticated'})`);
    return {
      server,
      locked,
      boundHost,
      boundPort,
      close: async () => {
        await Promise.all(listeners.map((listener) => closeServer(listener)));
      },
    };
  } catch (error) {
    await Promise.allSettled(listeners.map((server) => closeServer(server, true)));
    throw error;
  }
}
