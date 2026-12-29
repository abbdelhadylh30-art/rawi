import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type UrlGuardCode = 'invalid' | 'private' | 'unreachable';

export class UrlGuardError extends Error {
  code: UrlGuardCode;
  constructor(message: string, code: UrlGuardCode) {
    super(message);
    this.name = 'UrlGuardError';
    this.code = code;
  }
}

/** Accepts "example.com", "https://example.com/path", "localhost:3000". */
export function normalizeUrl(input: string): URL {
  let raw = (input ?? '').trim();
  if (!raw) throw new UrlGuardError('Enter a website address.', 'invalid');
  if (/\s/.test(raw)) throw new UrlGuardError('The address contains spaces.', 'invalid');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const host = raw.split(/[/?#]/)[0];
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
    raw = `${local ? 'http' : 'https'}://${raw}`;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlGuardError(`"${input}" is not a valid web address.`, 'invalid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UrlGuardError('Only http:// and https:// addresses are supported.', 'invalid');
  }
  if (url.username || url.password) {
    throw new UrlGuardError('Addresses with embedded credentials are not allowed.', 'invalid');
  }
  if (!url.hostname) throw new UrlGuardError('The address has no hostname.', 'invalid');
  return url;
}

/** True for loopback, private, link-local, CGNAT, multicast and reserved ranges. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (ip === '::' || ip === '::1') return true;
  const mapped = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isPrivateAddress(mapped[1]);
  if (ip.startsWith('64:ff9b:') || ip.startsWith('100:') || ip.startsWith('2001:db8:')) return true;
  return ip.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(ip) || ip.startsWith('ff');
}

function isPrivateHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  );
}

const dnsCache = new Map<string, { addresses: string[]; expiresAt: number }>();

async function resolve(hostname: string): Promise<string[]> {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.addresses;
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  const list = addresses.map((a) => a.address);
  dnsCache.set(hostname, { addresses: list, expiresAt: Date.now() + 60_000 });
  return list;
}

/**
 * SSRF guard: makes sure a URL points at a publicly routable host before a browser
 * is pointed at it. With `allowPrivate` (local development on your own machine)
 * everything except malformed URLs is accepted.
 */
export async function assertSafeUrl(url: URL, options: { allowPrivate?: boolean } = {}): Promise<void> {
  const hostname = url.hostname;
  if (isPrivateHostname(hostname) && !options.allowPrivate) {
    throw new UrlGuardError(`${hostname} is a private address. Enable "Allow local addresses" to capture it.`, 'private');
  }
  if (isIP(hostname.replace(/^\[|\]$/g, ''))) {
    if (!options.allowPrivate && isPrivateAddress(hostname)) {
      throw new UrlGuardError(`${hostname} is a private address. Enable "Allow local addresses" to capture it.`, 'private');
    }
    return;
  }
  let addresses: string[];
  try {
    addresses = await resolve(hostname);
  } catch {
    throw new UrlGuardError(`Could not resolve ${hostname}.`, 'unreachable');
  }
  if (!options.allowPrivate) {
    const hit = addresses.find((a) => isPrivateAddress(a));
    if (hit) {
      throw new UrlGuardError(`${hostname} resolves to a private address (${hit}).`, 'private');
    }
  }
}
