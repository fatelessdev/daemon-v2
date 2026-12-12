import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * The targets FetchUrl's description tells the model it does not fetch:
 * non-HTTP(S) schemes, credentialed URLs, localhost and loopback, private and
 * link-local addresses, `.local`/`.internal` hosts and cloud metadata. The
 * WHATWG URL parser already turns hex, octal and integer IPv4 spellings into
 * dotted quads, so only the parsed host is checked.
 *
 * A host name is resolved and refused when any of its addresses is not public,
 * with one exception: a `fc00::/7` ULA AAAA record beside an all-public A set
 * (fake-ip VPN and proxy resolvers pair public A records with a ULA AAAA).
 * Private A records, `fe80::/10`, loopback and IPv6 transition ranges are
 * refused. DNS rebinding is not closed because Bun's `fetch` cannot be pinned
 * to the checked address.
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
  if (addresses.length > 0 && !isAllowedResolution(addresses)) {
    return `Refusing to fetch ${host}: it resolves to a private or reserved address`;
  }
  return null;
}

const METADATA_HOSTS = new Set([
  'metadata.goog',
  'metadata.tencentyun.com',
  'instance-data',
]);

const BLOCKED_ADDRESSES = new BlockList();
// IPv4 reserved/private ranges (BlockList also matches IPv4-mapped IPv6 against these).
BLOCKED_ADDRESSES.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('10.0.0.0', 8, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('100.64.0.0', 10, 'ipv4'); // CGNAT, Alibaba metadata
BLOCKED_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, cloud metadata
BLOCKED_ADDRESSES.addSubnet('172.16.0.0', 12, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('192.168.0.0', 16, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('192.0.0.0', 24, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('192.0.2.0', 24, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('198.18.0.0', 15, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('224.0.0.0', 3, 'ipv4'); // multicast and reserved
// IPv6 reserved, private, and transition ranges.
BLOCKED_ADDRESSES.addSubnet('::', 96, 'ipv6'); // unspecified, loopback, IPv4-compatible
BLOCKED_ADDRESSES.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known prefix
BLOCKED_ADDRESSES.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use prefix
BLOCKED_ADDRESSES.addSubnet('2002::', 16, 'ipv6'); // 6to4
BLOCKED_ADDRESSES.addSubnet('2001::', 32, 'ipv6'); // Teredo
BLOCKED_ADDRESSES.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
BLOCKED_ADDRESSES.addSubnet('fe80::', 10, 'ipv6'); // link-local
BLOCKED_ADDRESSES.addSubnet('fec0::', 10, 'ipv6'); // site-local
BLOCKED_ADDRESSES.addSubnet('fc00::', 7, 'ipv6'); // unique-local
BLOCKED_ADDRESSES.addSubnet('ff00::', 8, 'ipv6'); // multicast
BLOCKED_ADDRESSES.addSubnet('::ffff:0:0:0', 96, 'ipv6'); // SIIT

const ULA_IPV6 = new BlockList();
ULA_IPV6.addSubnet('fc00::', 7, 'ipv6');

function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  return (
    version !== 0 &&
    !BLOCKED_ADDRESSES.check(address, version === 6 ? 'ipv6' : 'ipv4')
  );
}

function isAllowedResolution(addresses: string[]): boolean {
  if (addresses.every(isPublicAddress)) return true;
  // Fake-ip VPN/proxy resolvers pair public A records with a ULA AAAA.
  return (
    addresses.some((address) => isIP(address) === 4) &&
    addresses.every(
      (address) =>
        isPublicAddress(address) ||
        (isIP(address) === 6 && ULA_IPV6.check(address, 'ipv6'))
    )
  );
}
