'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAcl, normalizeAddress, parseCidr, unsafeReason } = require('../src/acl');

test('deny by default when no allow-list is configured', () => {
  const acl = createAcl({});
  const verdict = acl.check('192.168.1.10', 22);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.detail, 'no-allowlist');
});

test('allows an exact IP and port from the allow-list', () => {
  const acl = createAcl({
    allowed_targets: [{ ip: '192.168.1.10', tcp_ports: [22, 443] }],
  });
  assert.equal(acl.check('192.168.1.10', 22).allowed, true);
  assert.equal(acl.check('192.168.1.10', 443).allowed, true);
  assert.equal(acl.check('192.168.1.10', 80).allowed, false);
  assert.equal(acl.check('192.168.1.11', 22).allowed, false);
});

test('tcp_ports: "all" allows every port on the range', () => {
  const acl = createAcl({
    allowed_targets: [{ cidr: '192.168.0.0/16', tcp_ports: 'all' }],
  });
  assert.equal(acl.check('192.168.1.10', 22).allowed, true);
  assert.equal(acl.check('192.168.1.10', 65535).allowed, true);
  assert.equal(acl.check('10.1.2.3', 80).allowed, false);
  assert.deepEqual(acl.entries[0].ports, 'all');
});

test('an entry without tcp_ports allows nothing', () => {
  const acl = createAcl({
    allowed_targets: [{ cidr: '192.168.0.0/16' }],
  });
  assert.equal(acl.check('192.168.1.10', 22).allowed, false);
  assert.equal(acl.check('192.168.1.10', 65535).allowed, false);
  assert.deepEqual(acl.entries[0].ports, []);
});

test('UDP ports are separate from TCP and deny by default', () => {
  const tcpOnly = createAcl({ allowed_targets: [{ ip: '192.168.1.10', tcp_ports: 'all' }] });
  assert.equal(tcpOnly.check('192.168.1.10', 53, 'udp').allowed, false);

  const udpOnly = createAcl({ allowed_targets: [{ ip: '192.168.1.10', udp_ports: [53] }] });
  assert.equal(udpOnly.check('192.168.1.10', 53, 'udp').allowed, true);
  assert.equal(udpOnly.check('192.168.1.10', 54, 'udp').allowed, false);
  assert.equal(udpOnly.check('192.168.1.10', 53, 'tcp').allowed, false);

  const allUdp = createAcl({ allowed_targets: [{ cidr: '10.0.0.0/8', udp_ports: 'all' }] });
  assert.equal(allUdp.check('10.1.2.3', 5353, 'udp').allowed, true);
  assert.equal(allUdp.entries[0].udpPorts, 'all');
});

test('matches CIDR ranges', () => {
  const acl = createAcl({
    allowed_targets: [{ cidr: '192.168.1.0/24', tcp_ports: [8080] }],
  });
  assert.equal(acl.check('192.168.1.10', 8080).allowed, true);
  assert.equal(acl.check('192.168.1.1', 8080).allowed, true);
  assert.equal(acl.check('192.168.32.1', 8080).allowed, false);
});

test('rejects loopback even when allow-listed', () => {
  const acl = createAcl({
    allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [22] }],
  });
  assert.equal(acl.check('127.0.0.1', 22).allowed, false);
  assert.equal(acl.check('127.0.0.1', 22).detail, 'loopback');
});

test('rejects link-local, cloud metadata, multicast and broadcast', () => {
  const acl = createAcl({
    allowed_targets: [
      { cidr: '169.254.0.0/16', tcp_ports: [80] },
      { ip: '169.254.169.254', tcp_ports: [80] },
      { cidr: '224.0.0.0/4', tcp_ports: [80] },
      { ip: '255.255.255.255', tcp_ports: [80] },
      { ip: '0.0.0.0', tcp_ports: [80] },
    ],
  });
  assert.equal(acl.check('169.254.1.2', 80).allowed, false);
  assert.equal(acl.check('169.254.169.254', 80).detail, 'cloud-metadata');
  assert.equal(acl.check('239.1.1.1', 80).detail, 'multicast');
  assert.equal(acl.check('255.255.255.255', 80).allowed, false);
  assert.equal(acl.check('0.0.0.0', 80).detail, 'unspecified');
});

test('explicit opt-in allows unsafe targets that are allow-listed', () => {
  const acl = createAcl({
    allow_unsafe_targets: true,
    allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [8080] }],
  });
  assert.equal(acl.check('127.0.0.1', 8080).allowed, true);
  assert.equal(acl.check('127.0.0.1', 8081).allowed, false);
  // Still deny-listed even with the opt-in.
  assert.equal(acl.check('127.0.0.2', 8080).allowed, false);
});

test('IPv4-mapped IPv6 is normalized to IPv4', () => {
  const acl = createAcl({
    allowed_targets: [{ cidr: '192.168.1.0/24', tcp_ports: [22] }],
  });
  const verdict = acl.check('::ffff:192.168.1.10', 22);
  assert.equal(verdict.allowed, true);
  const addr = normalizeAddress('::ffff:192.168.1.10');
  assert.equal(addr.family, 4);
});

test('supports IPv6 CIDR allow-lists', () => {
  const acl = createAcl({
    allowed_targets: [{ cidr: 'fd00:1234::/32', tcp_ports: [443] }],
  });
  assert.equal(acl.check('fd00:1234::1', 443).allowed, true);
  assert.equal(acl.check('fd00:9999::1', 443).allowed, false);
});

test('rejects IPv6 loopback, link-local and multicast', () => {
  const acl = createAcl({
    allowed_targets: [{ cidr: '::/0', tcp_ports: [80] }],
  });
  assert.equal(acl.check('::1', 80).detail, 'loopback');
  assert.equal(acl.check('fe80::1', 80).detail, 'link-local');
  assert.equal(acl.check('ff02::1', 80).detail, 'multicast');
});

test('rejects invalid addresses and ports', () => {
  const acl = createAcl({ allowed_targets: [{ ip: '10.0.0.1', tcp_ports: [22] }] });
  assert.equal(acl.check('not-an-ip', 22).detail, 'invalid-address');
  assert.equal(acl.check('10.0.0.1', 0).detail, 'invalid-port');
  assert.equal(acl.check('10.0.0.1', 70000).detail, 'invalid-port');
});

test('parseCidr and unsafeReason helpers behave', () => {
  assert.deepEqual(parseCidr('10.0.0.0/8'), { family: 4, base: 0x0a000000n, prefix: 8, bits: 32 });
  assert.equal(parseCidr('10.0.0.0/33'), null);
  assert.equal(parseCidr('garbage'), null);
  assert.equal(unsafeReason(normalizeAddress('127.0.0.1')), 'loopback');
  assert.equal(unsafeReason(normalizeAddress('10.0.0.1')), null);
});
