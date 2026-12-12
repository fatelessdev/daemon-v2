import { expect, mock, test } from 'bun:test';

const dnsRecords = new Map<string, Array<{ address: string; family: number }>>([
  [
    'mixed-loopback.example',
    [
      { address: '127.0.0.1', family: 4 },
      { address: '93.184.216.34', family: 4 },
    ],
  ],
  [
    'mixed-metadata.example',
    [
      { address: '169.254.169.254', family: 4 },
      { address: '93.184.216.34', family: 4 },
    ],
  ],
  [
    'fake-ip.example',
    [
      { address: '93.184.216.34', family: 4 },
      { address: 'fc00::1234', family: 6 },
    ],
  ],
]);

mock.module('node:dns/promises', () => ({
  lookup: async (host: string) => {
    const records = dnsRecords.get(host);
    if (!records) {
      throw new Error(`ENOTFOUND ${host}`);
    }
    return records;
  },
}));

const { blockedTarget } = await import('./address-guard');

test.each([
  { url: 'http://[64:ff9b::169.254.169.254]/', blocked: true },
  { url: 'http://[::127.0.0.1]/', blocked: true },
  { url: 'http://[::ffff:0:127.0.0.1]/', blocked: true },
  { url: 'http://[2002:7f00:1::]/', blocked: true },
  { url: 'http://[fec0::1]/', blocked: true },
  { url: 'http://mixed-loopback.example/', blocked: true },
  { url: 'http://mixed-metadata.example/', blocked: true },
  { url: 'http://[2606:4700:4700::1111]/', blocked: false },
  { url: 'http://fake-ip.example/', blocked: false },
])('blockedTarget($url) -> blocked=$blocked', async ({ url, blocked }) => {
  const refusal = await blockedTarget(new URL(url));
  if (blocked) {
    expect(refusal).not.toBeNull();
  } else {
    expect(refusal).toBeNull();
  }
});
