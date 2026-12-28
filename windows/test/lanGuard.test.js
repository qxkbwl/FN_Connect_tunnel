'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  checkGatewayLan,
  checkGatewayLanOnHost,
  cidrContainsAddress,
  cidrsOverlap,
  gatewayLanMessage,
  localSubnets,
} = require('../src/lanGuard');

const v4Interfaces = {
  Ethernet: [
    { address: '192.0.2.65', family: 'IPv4', internal: false, cidr: '192.0.2.65/24' },
    { address: 'fe80::1', family: 'IPv6', internal: false, cidr: 'fe80::1/64' },
  ],
  Loopback: [
    { address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' },
  ],
};

const v6Interfaces = {
  LAN: [
    { address: 'fd00:1234::2', family: 'IPv6', internal: false, cidr: 'fd00:1234::2/64' },
  ],
};

test('cidrContainsAddress matches IPv4 addresses inside and outside a CIDR', () => {
  const cidr = { addr: '192.0.2.0', prefix: 24 };
  assert.equal(cidrContainsAddress(cidr, '192.0.2.65'), true);
  assert.equal(cidrContainsAddress(cidr, '192.0.2.0'), true);
  assert.equal(cidrContainsAddress(cidr, '192.168.32.1'), false);
  assert.equal(cidrContainsAddress(cidr, '10.0.0.1'), false);
});

test('cidrContainsAddress matches IPv6 addresses inside and outside a CIDR', () => {
  const cidr = { addr: 'fd00:1234::', prefix: 64 };
  assert.equal(cidrContainsAddress(cidr, 'fd00:1234::2'), true);
  assert.equal(cidrContainsAddress(cidr, 'fd00:1234::abcd'), true);
  assert.equal(cidrContainsAddress(cidr, 'fd00:1235::1'), false);
});

test('cidrsOverlap detects overlapping and disjoint IPv4/IPv6 networks', () => {
  assert.equal(cidrsOverlap(
    { addr: '192.0.2.0', prefix: 24 },
    { addr: '192.0.2.128', prefix: 25 },
  ), true);
  assert.equal(cidrsOverlap(
    { addr: '192.0.2.0', prefix: 25 },
    { addr: '192.0.2.128', prefix: 25 },
  ), false);
  assert.equal(cidrsOverlap(
    { addr: '10.0.0.0', prefix: 8 },
    { addr: '192.0.2.0', prefix: 24 },
  ), false);
  assert.equal(cidrsOverlap(
    { addr: 'fd00::', prefix: 8 },
    { addr: 'fd00:1234::', prefix: 64 },
  ), true);
  assert.equal(cidrsOverlap(
    { addr: 'fd00::', prefix: 8 },
    { addr: 'fe80::', prefix: 64 },
  ), false);
});

test('localSubnets reads non-internal CIDRs and falls back to netmask', () => {
  assert.deepEqual(localSubnets(v4Interfaces), ['192.0.2.65/24', 'fe80::1/64']);
  const netmaskOnly = {
    Ethernet: [
      { address: '192.0.2.65', netmask: '255.255.255.0', family: 'IPv4', internal: false },
      { address: 'fd00::2', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
    ],
  };
  assert.deepEqual(localSubnets(netmaskOnly), ['192.0.2.65/24', 'fd00::2/64']);
  assert.deepEqual(localSubnets({}), []);
});

test('entry hostname resolved onto the local subnet is blocked', async () => {
  const lookups = [];
  const check = await checkGatewayLanOnHost({
    entryUrl: 'wss://gw.example.test:443',
    interfaces: v4Interfaces,
    routes: [],
    lookup: async (host, opts) => {
      lookups.push({ host, opts });
      return [{ address: '192.0.2.20', family: 4 }];
    },
  });
  assert.equal(check.inGatewayLan, true);
  assert.match(check.detail, /gw\.example\.test/);
  assert.match(check.detail, /192\.0\.2\.65\/24/);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].host, 'gw.example.test');
  assert.deepEqual(lookups[0].opts, { all: true });
});

test('entry that is a literal IP inside a local IPv4 or IPv6 subnet is blocked', () => {
  const v4 = checkGatewayLan({
    entryUrl: 'ws://192.0.2.83:18081',
    interfaces: v4Interfaces,
    routes: [],
  });
  assert.equal(v4.inGatewayLan, true);
  assert.match(v4.detail, /192\.0\.2\.83/);

  const v6 = checkGatewayLan({
    entryUrl: 'wss://[fd00:1234::abcd]:443',
    interfaces: v6Interfaces,
    routes: [],
  });
  assert.equal(v6.inGatewayLan, true);
  assert.match(v6.detail, /fd00:1234::abcd/);
  assert.match(v6.detail, /fd00:1234::2\/64/);
});

test('configured TUN routes overlapping the local subnet are blocked', async () => {
  const check = await checkGatewayLanOnHost({
    entryUrl: 'wss://gw.example.test',
    interfaces: v4Interfaces,
    routes: ['192.0.2.128/25'],
    lookup: async () => [{ address: '203.0.113.10', family: 4 }],
  });
  assert.equal(check.inGatewayLan, true);
  assert.match(check.detail, /192\.0\.2\.128\/25/);
  assert.match(check.detail, /192\.0\.2\.65\/24/);
});

test('external entry with non-overlapping routes is allowed', async () => {
  const check = await checkGatewayLanOnHost({
    entryUrl: 'wss://gw.example.test',
    interfaces: v4Interfaces,
    routes: ['10.66.0.0/24', '172.16.0.0/16'],
    lookup: async () => [{ address: '203.0.113.10', family: 4 }],
  });
  assert.equal(check.inGatewayLan, false);
  assert.equal(gatewayLanMessage(check), '');
});

test('empty or invalid interfaces never block', () => {
  const cases = [
    {},
    { Loopback: [{ address: '127.0.0.1', internal: true, cidr: '127.0.0.1/8' }] },
    { Broken: [{ address: 'not-an-ip', internal: false, cidr: 'not-an-ip/24' }] },
    { Empty: [] },
  ];
  for (const interfaces of cases) {
    const check = checkGatewayLan({
      entryUrl: 'ws://192.0.2.5:8080',
      interfaces,
      routes: ['192.0.2.0/24'],
      entryAddresses: ['192.0.2.5'],
    });
    assert.equal(check.inGatewayLan, false, JSON.stringify(interfaces));
    assert.equal(gatewayLanMessage(check), '');
  }
  const undefinedInterfaces = checkGatewayLan({
    entryUrl: 'ws://192.0.2.5:8080',
    interfaces: undefined,
    routes: ['192.0.2.0/24'],
  });
  assert.equal(undefinedInterfaces.inGatewayLan, false);
});

test('gatewayLanMessage includes the blocking reason', () => {
  assert.equal(gatewayLanMessage(null), '');
  assert.equal(gatewayLanMessage({ inGatewayLan: false }), '');
  assert.equal(gatewayLanMessage({ inGatewayLan: true }), '已经在内网，不能启动隧道服务');
  const detailed = gatewayLanMessage({ inGatewayLan: true, detail: '网关入口在内网' });
  assert.match(detailed, /已经在内网，不能启动隧道服务/);
  assert.equal(detailed, '已经在内网，不能启动隧道服务（网关入口在内网）');
});
