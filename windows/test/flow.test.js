'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../src/protocol');
const { ClientStream } = require('../src/tunnelClient');

function fakeClient(limits = {}) {
  const sent = [];
  return {
    limits,
    stats: { txBytes: 0, rxBytes: 0 },
    streams: new Map(),
    sent,
    _send(buf) {
      sent.push(protocol.decodeMessage(buf));
    },
  };
}

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

function makeStream(limits) {
  const client = fakeClient(limits);
  const stream = new ClientStream({ client, streamId: 1, host: 'h', port: 1, log });
  return { client, stream };
}

test('outbound data waits for gateway credit and is sent in order', () => {
  const { client, stream } = makeStream({ streamQueueBytes: 131072 });

  assert.equal(stream.write(Buffer.alloc(70000, 1)), false, 'over the low watermark');
  assert.equal(client.sent.length, 0, 'nothing sent without credit');

  stream._onCredit(1000);
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].typeCode, protocol.TYPES.DATA);
  assert.equal(client.sent[0].bytes.length, 1000);
  assert.equal(client.sent[0].seq, 0);

  stream._onCredit(69000);
  // 70000 was split into 65536 + 4464; after the 1000-byte partial send the
  // remaining 69000 drains as 64536 + 4464.
  assert.deepEqual(client.sent.slice(1).map((m) => m.bytes.length), [64536, 4464]);
  assert.deepEqual(client.sent.map((m) => m.seq), [0, 1, 2]);
  assert.equal(stream.queuedBytes, 0);
});

test('outbound data is split into MAX_CHUNK frames with increasing seq', () => {
  const { client, stream } = makeStream({ streamQueueBytes: 1024 * 1024 });
  stream._onCredit(300000);
  stream.write(Buffer.alloc(200000));

  const sizes = client.sent.map((m) => m.bytes.length);
  assert.deepEqual(sizes, [65536, 65536, 65536, 3392]);
  assert.deepEqual(client.sent.map((m) => m.seq), [0, 1, 2, 3]);
});

test('a datagram is never split, even when credit is partial', () => {
  const { client, stream } = makeStream({ streamQueueBytes: 131072 });
  const datagram = Buffer.alloc(2000, 7);
  stream.writeDatagram(datagram);
  stream._onCredit(1000);
  assert.equal(client.sent.length, 0, 'wait for the whole datagram to fit');
  stream._onCredit(1000);
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].bytes.length, 2000);
  assert.deepEqual(client.sent[0].bytes, datagram);
});

test('an oversized datagram is dropped without breaking the stream', () => {
  const { client, stream } = makeStream({ maxUdpDatagramBytes: 100 });
  stream.writeDatagram(Buffer.alloc(101));
  stream._onCredit(1000);
  assert.equal(client.sent.length, 0);
  stream.writeDatagram(Buffer.alloc(100));
  assert.equal(client.sent.length, 1);
});

test('drain fires once the queue drops to the low watermark', () => {
  const { stream } = makeStream({ streamQueueBytes: 131072 });
  let drains = 0;
  stream.on('drain', () => { drains += 1; });

  stream.write(Buffer.alloc(70000));
  assert.equal(drains, 0);
  stream._onCredit(40000); // 30000 queued, below the 65536 watermark
  assert.equal(drains, 1);
});

test('a closed stream stops sending queued data', () => {
  const { client, stream } = makeStream({ streamQueueBytes: 131072 });
  stream.write(Buffer.alloc(70000));
  stream.close('test_close');
  const before = client.sent.length;
  stream._onCredit(70000);
  assert.equal(client.sent.length, before);
  assert.equal(stream.queuedBytes, 0);
});
