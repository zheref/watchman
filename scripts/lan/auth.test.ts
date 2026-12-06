import { describe, expect, it } from 'vitest';
import {
  MIN_PASSWORD_LENGTH,
  createBasicAuthVerifier,
  parseBasicAuthHeader,
  validateCredential,
} from './auth.ts';

describe('validateCredential', () => {
  it('refuses missing, empty, whitespace-only, placeholder, too-short and control-char passwords', () => {
    expect(validateCredential('watchman', undefined)).toMatchObject({
      ok: false,
      state: 'missing',
    });
    expect(validateCredential('watchman', '')).toMatchObject({ ok: false, state: 'empty' });
    expect(validateCredential('watchman', '            ')).toMatchObject({
      ok: false,
      state: 'empty',
    });
    expect(validateCredential('watchman', 'CHANGE-ME-before-first-start')).toMatchObject({
      ok: false,
      state: 'placeholder',
    });
    expect(validateCredential('watchman', 'my-change-me-value-1234')).toMatchObject({
      ok: false,
      state: 'placeholder',
    });
    expect(validateCredential('watchman', 'password1234')).toMatchObject({
      ok: false,
      state: 'placeholder',
    });
    expect(validateCredential('watchman', 'aaaaaaaaaaaa')).toMatchObject({
      ok: false,
      state: 'placeholder',
    });
    expect(validateCredential('watchman', 'short-12345')).toMatchObject({
      ok: false,
      state: 'too-short',
    });
    expect(validateCredential('watchman', 'good-prefix-\n-injected')).toMatchObject({
      ok: false,
      state: 'invalid',
    });
  });

  it('refuses missing or malformed usernames', () => {
    expect(validateCredential('', 'synthetic-test-pass-987654')).toMatchObject({
      ok: false,
      state: 'invalid',
    });
    expect(validateCredential('bad:user', 'synthetic-test-pass-987654')).toMatchObject({
      ok: false,
      state: 'invalid',
    });
    expect(validateCredential('bad\nuser', 'synthetic-test-pass-987654')).toMatchObject({
      ok: false,
      state: 'invalid',
    });
  });

  it('accepts strong credentials including colons and dollar signs without echoing them', () => {
    expect(MIN_PASSWORD_LENGTH).toBeGreaterThanOrEqual(12);
    const pw = 'synthetic:$pass:with:colons-2026';
    const result = validateCredential('watchman', pw);
    expect(result).toEqual({ ok: true, state: 'set' });
    expect(JSON.stringify(result)).not.toContain(pw);
  });

  it('never includes the rejected password value in error reasons', () => {
    const shortSecret = 'ab3$x!9';
    const result = validateCredential('watchman', shortSecret);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(shortSecret);
  });
});

describe('parseBasicAuthHeader', () => {
  it('parses valid Basic headers and preserves colons inside the password', () => {
    const encoded = Buffer.from('watchman:part1:part2:$3', 'utf8').toString('base64');
    expect(parseBasicAuthHeader(`Basic ${encoded}`)).toEqual({
      user: 'watchman',
      password: 'part1:part2:$3',
    });
  });

  it('rejects missing, non-Basic, oversized, non-base64, or colon-less headers', () => {
    expect(parseBasicAuthHeader(undefined)).toBeNull();
    expect(parseBasicAuthHeader('Bearer abcdef123456')).toBeNull();
    expect(parseBasicAuthHeader('Basic not!valid!base64')).toBeNull();
    expect(
      parseBasicAuthHeader(`Basic ${Buffer.from('no-colon-here', 'utf8').toString('base64')}`),
    ).toBeNull();
    expect(parseBasicAuthHeader(`Basic ${'A'.repeat(5000)}`)).toBeNull();
  });
});

describe('createBasicAuthVerifier', () => {
  it('verifies matching credentials in constant time and rejects mismatches', () => {
    const verify = createBasicAuthVerifier('watchman', 'synthetic-test-pass-987654');
    const good = `Basic ${Buffer.from('watchman:synthetic-test-pass-987654', 'utf8').toString('base64')}`;
    const wrongPass = `Basic ${Buffer.from('watchman:synthetic-wrong-pass', 'utf8').toString('base64')}`;
    const wrongUser = `Basic ${Buffer.from('other:synthetic-test-pass-987654', 'utf8').toString('base64')}`;
    const shortPass = `Basic ${Buffer.from('watchman:x', 'utf8').toString('base64')}`;

    expect(verify(good)).toBe(true);
    expect(verify(wrongPass)).toBe(false);
    expect(verify(wrongUser)).toBe(false);
    expect(verify(shortPass)).toBe(false);
    expect(verify(undefined)).toBe(false);
  });
});
