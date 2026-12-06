import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Minimum accepted length for WATCHMAN_LAN_PASSWORD before non-loopback serving is allowed. */
export const MIN_PASSWORD_LENGTH = 12;

/** Maximum accepted Authorization header byte length (guards against oversized header DoS). */
const MAX_AUTH_HEADER_LENGTH = 4096;

/** Exact lowercase passwords refused as known weak defaults or placeholders. */
const KNOWN_PLACEHOLDERS = new Set([
  'placeholder',
  'password',
  'password123',
  'password1234',
  '123456789012',
  'watchman',
  'watchman-lan',
  'your-password',
  'your-password-here',
  'set-me',
  'replace-me',
  'todo',
  'secret',
  'example',
  'default',
]);

/** Substrings that mark an unedited placeholder password (case-insensitive). */
const PLACEHOLDER_SUBSTRINGS = ['change-me', 'changeme', 'change_me', 'replace-me', 'replace_me'];

export type CredentialState = 'set' | 'missing' | 'empty' | 'placeholder' | 'too-short' | 'invalid';

export type CredentialValidation =
  | { ok: true; state: 'set' }
  | { ok: false; state: Exclude<CredentialState, 'set'>; reason: string };

/**
 * Validates the configured LAN Basic Auth username and password without ever echoing a secret
 * value into the returned status or reason.
 */
export function validateCredential(
  user: string | undefined,
  password: string | undefined,
): CredentialValidation {
  if (user === undefined || user.trim().length === 0) {
    return { ok: false, state: 'invalid', reason: 'WATCHMAN_LAN_USER must be non-empty' };
  }
  if (/[\r\n\0:]/.test(user)) {
    return {
      ok: false,
      state: 'invalid',
      reason: 'WATCHMAN_LAN_USER must not contain colons or control characters',
    };
  }
  if (password === undefined) {
    return { ok: false, state: 'missing', reason: 'WATCHMAN_LAN_PASSWORD is not set' };
  }
  if (/[\r\n\0]/.test(password)) {
    return {
      ok: false,
      state: 'invalid',
      reason: 'WATCHMAN_LAN_PASSWORD must not contain control characters',
    };
  }
  const trimmed = password.trim();
  if (trimmed.length === 0) {
    return { ok: false, state: 'empty', reason: 'WATCHMAN_LAN_PASSWORD is empty' };
  }
  const lower = trimmed.toLowerCase();
  if (
    KNOWN_PLACEHOLDERS.has(lower) ||
    PLACEHOLDER_SUBSTRINGS.some((needle) => lower.includes(needle)) ||
    /^([a-z0-9])\1+$/i.test(trimmed)
  ) {
    return {
      ok: false,
      state: 'placeholder',
      reason: 'WATCHMAN_LAN_PASSWORD is still set to a placeholder or trivial value',
    };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      state: 'too-short',
      reason: `WATCHMAN_LAN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    };
  }
  return { ok: true, state: 'set' };
}

export interface ParsedBasicAuth {
  user: string;
  password: string;
}

const BASIC_HEADER_RE = /^Basic\s+([A-Za-z0-9+/=]+)$/i;

/**
 * Parses an HTTP Basic Authorization header. Returns null on malformed input, oversized headers,
 * non-Basic schemes, or payloads without a username:password separator.
 */
export function parseBasicAuthHeader(header: string | undefined): ParsedBasicAuth | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > MAX_AUTH_HEADER_LENGTH) {
    return null;
  }
  const match = BASIC_HEADER_RE.exec(header.trim());
  if (!match) return null;
  const token = match[1]!;
  if (token.length % 4 === 1) return null;
  const decoded = Buffer.from(token, 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 0) return null;
  return {
    user: decoded.slice(0, sep),
    password: decoded.slice(sep + 1),
  };
}

/**
 * Returns a constant-time HTTP Basic Auth verifier. Both expected and supplied fields are hashed
 * with a per-process ephemeral HMAC-SHA256 key so comparison always operates on fixed 32-byte
 * digests without length or username-enumeration timing oracles.
 */
export function createBasicAuthVerifier(
  expectedUser: string,
  expectedPassword: string,
): (header: string | undefined) => boolean {
  const key = randomBytes(32);
  const digest = (value: string): Buffer =>
    createHmac('sha256', key).update(value, 'utf8').digest();
  const expectedUserMac = digest(expectedUser);
  const expectedPassMac = digest(expectedPassword);

  return (header: string | undefined): boolean => {
    const parsed = parseBasicAuthHeader(header);
    if (!parsed) return false;
    const userOk = timingSafeEqual(digest(parsed.user), expectedUserMac);
    const passOk = timingSafeEqual(digest(parsed.password), expectedPassMac);
    return userOk && passOk;
  };
}
