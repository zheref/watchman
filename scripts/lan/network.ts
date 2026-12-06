import { isIP } from 'node:net';

const LOOPBACK_NAMES = new Set(['localhost', '::1', '[::1]']);

/**
 * Normalizes a socket remoteAddress string: trims whitespace, strips IPv6 zone IDs (`%en0`),
 * and unwraps IPv4-mapped IPv6 addresses (`::ffff:192.168.1.1` and `::ffff:c0a8:0101`).
 */
export function normalizeClientIp(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  let value = raw.trim().toLowerCase();
  if (value.length === 0) return '';

  const zoneIdx = value.indexOf('%');
  if (zoneIdx >= 0) value = value.slice(0, zoneIdx);

  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }

  if (value.startsWith('::ffff:')) {
    const tail = value.slice('::ffff:'.length);
    if (isIP(tail) === 4) return tail;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return value;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isAllowedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b] = octets;
  // Loopback: 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918: 10.0.0.0/8
  if (a === 10) return true;
  // RFC1918: 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // RFC1918: 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // Link-local (APIPA): 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  return false;
}

function parseIpv6FirstHextet(ip: string): number | null {
  if (isIP(ip) !== 6) return null;
  if (ip === '::1') return 0;
  if (ip.startsWith('::')) return 0;
  const first = ip.split(':')[0] ?? '';
  if (!/^[0-9a-f]{1,4}$/.test(first)) return null;
  return Number.parseInt(first, 16);
}

function isAllowedIpv6(ip: string): boolean {
  if (isIP(ip) !== 6) return false;
  // Loopback: ::1 (including expanded forms like 0:0:0:0:0:0:0:1)
  if (ip === '::1' || /^(?:0{1,4}:){7}0{0,3}1$/.test(ip)) return true;
  const first = parseIpv6FirstHextet(ip);
  if (first === null) return false;
  // Link-local: fe80::/10 (0xfe80 .. 0xfebf)
  if ((first & 0xffc0) === 0xfe80) return true;
  // Unique Local Address (ULA): fc00::/7 (0xfc00 .. 0xfdff)
  if ((first & 0xfe00) === 0xfc00) return true;
  return false;
}

/**
 * Defense-in-depth client IP allowlist: admits only loopback (127.0.0.0/8, ::1), RFC1918 private
 * IPv4 (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10), and IPv6 ULA (fc00::/7).
 */
export function isAllowedLanClient(rawAddress: string | undefined): boolean {
  const ip = normalizeClientIp(rawAddress);
  if (ip.length === 0) return false;
  const kind = isIP(ip);
  if (kind === 4) return isAllowedIpv4(ip);
  if (kind === 6) return isAllowedIpv6(ip);
  return false;
}

/** True when `host` binds only to local loopback (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (LOOPBACK_NAMES.has(normalized)) return true;
  const octets = parseIpv4Octets(normalized);
  return octets !== null && octets[0] === 127;
}
