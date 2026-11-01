import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * The targets FetchUrl's description tells the model it does not fetch:
 * non-HTTP(S) schemes, credentialed URLs, localhost and loopback, private and
 * link-local addresses, `.local`/`.internal` hosts and cloud metadata. The
 * WHATWG URL parser already turns hex, octal and integer IPv4 spellings into
 * dotted quads, so only the parsed host is checked.
 *
 * A host name is resolved and refused only when none of its addresses is
 * public: fake-ip resolvers (proxy and VPN tools) pair a public A record with
 * a private AAAA for every name, and refusing those would refuse the web.
 * Bun's fetch cannot be pinned to the checked address, so this narrows
 * rebinding rather than ruling it out.
 */
export async function blockedTarget(url: URL): Promise<string | null> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `Unsupported URL scheme: ${url.protocol} — only http and https are allowed`;
  }
  if (url.username || url.password) {
    return 'Credentialed URLs are not fetched';
  }
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    METADATA_HOSTS.has(host)
  ) {
    return `Refusing to fetch a local or internal host: ${host}`;
  }
  if (isIP(host)) {
    return isPublicAddress(host)
      ? null
      : `Refusing to fetch a private or reserved address: ${host}`;
  }
  let addresses: string[];
  try {
    addresses = (await lookup(host, { all: true, verbatim: true })).map(
      (entry) => entry.address
    );
  } catch {
    // Unresolvable here (or only through a proxy): the fetch reports it.
    return null;
  }
  if (addresses.length > 0 && !addresses.some(isPublicAddress)) {
    return `Refusing to fetch ${host}: it resolves only to private addresses`;
  }
  return null;
}

const METADATA_HOSTS = new Set([
  'metadata.goog',
  'metadata.tencentyun.com',
  'instance-data',
]);

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version !== 6) return false;
  const v6 = address.toLowerCase();
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return isPublicIpv4(mapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (hexMapped) {
    const high = Number.parseInt(hexMapped[1], 16);
    const low = Number.parseInt(hexMapped[2], 16);
    return isPublicIpv4(
      `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
    );
  }
  if (v6 === '::' || v6 === '::1') return false;
  const first = Number.parseInt(v6.split(':')[0] || '0', 16);
  // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
  if ((first & 0xfe00) === 0xfc00) return false;
  if ((first & 0xffc0) === 0xfe80) return false;
  if ((first & 0xff00) === 0xff00) return false;
  return true;
}

function isPublicIpv4(address: string): boolean {
  const [a, b, c] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT, Alibaba metadata
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false; // multicast and reserved
  return true;
}
