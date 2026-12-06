import { describe, expect, it } from 'vitest';
import { isAllowedLanClient, isLoopbackHost, normalizeClientIp } from './network.ts';

describe('normalizeClientIp', () => {
  it('strips IPv6 zone IDs and unwraps IPv4-mapped IPv6 addresses', () => {
    expect(normalizeClientIp('::ffff:192.168.1.81')).toBe('192.168.1.81');
    expect(normalizeClientIp('::FFFF:10.0.0.5')).toBe('10.0.0.5');
    expect(normalizeClientIp('::ffff:c0a8:0151')).toBe('192.168.1.81');
    expect(normalizeClientIp('fe80::1%en0')).toBe('fe80::1');
    expect(normalizeClientIp('  127.0.0.1  ')).toBe('127.0.0.1');
    expect(normalizeClientIp(undefined)).toBe('');
  });
});

describe('isAllowedLanClient', () => {
  it('allows loopback, RFC1918 IPv4, link-local IPv4/IPv6, and IPv6 ULA addresses', () => {
    const allowed = [
      '127.0.0.1',
      '127.255.255.254',
      '::1',
      '::ffff:127.0.0.1',
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.1.81',
      '::ffff:192.168.1.42',
      '169.254.1.1',
      'fe80::1',
      'fe80::a1b2:c3d4%en0',
      'febf::1234',
      'fc00::1',
      'fd12:3456:789a::1',
    ];
    for (const ip of allowed) {
      expect(isAllowedLanClient(ip), ip).toBe(true);
    }
  });

  it('refuses public, CGNAT, multicast, empty, and malformed addresses', () => {
    const refused = [
      undefined,
      '',
      'not-an-ip',
      '8.8.8.8',
      '1.1.1.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.1.1',
      '192.169.1.1',
      '100.64.0.1',
      '203.0.113.10',
      '::ffff:203.0.113.10',
      '2001:4860:4860::8888',
      'fec0::1',
      'ff02::1',
      '0.0.0.0',
      '::',
      '999.1.1.1',
    ];
    for (const ip of refused) {
      expect(isAllowedLanClient(ip), String(ip)).toBe(false);
    }
  });
});

describe('isLoopbackHost', () => {
  it('identifies loopback bind hosts and rejects wildcard or LAN addresses', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('127.0.0.42')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);

    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('192.168.1.81')).toBe(false);
    expect(isLoopbackHost('')).toBe(false);
  });
});
