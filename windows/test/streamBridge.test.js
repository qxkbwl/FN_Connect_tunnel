'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { bridgeSocketToStream } = require('../src/streamBridge');

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.paused = false;
    this.ended = false;
    this.writes = [];
    this.writeResult = true;
  }

  write(chunk) {
    this.writes.push(Buffer.from(chunk));
    return this.writeResult;
  }

  pause() { this.paused = true; }
  resume() { this.paused = false; }
  end() { this.ended = true; }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.closed = false;
    this.closes = [];
    this.acks = [];
    this.writes = [];
    this.writeResult = true;
    this.ended = false;
  }

  write(chunk) {
    this.writes.push(Buffer.from(chunk));
    return this.writeResult;
  }

  end() { this.ended = true; }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.closes.push(reason);
    this.emit('close', reason);
  }

  ackInbound(n) { this.acks.push(n); }
}

function setup() {
  const socket = new FakeSocket();
  const stream = new FakeStream();
  bridgeSocketToStream(socket, stream, null);
  return { socket, stream };
}

test('inbound credit is held while the local socket is backed up and released on drain', () => {
  const { socket, stream } = setup();
  socket.writeResult = false;
  stream.emit('data', Buffer.alloc(100));
  stream.emit('data', Buffer.alloc(50));
  assert.deepEqual(stream.acks, [], 'no credit until the socket drains');
  assert.equal(socket.writes.length, 2);

  socket.writeResult = true;
  socket.emit('drain');
  assert.deepEqual(stream.acks, [150], 'one batched ack for everything held');

  stream.emit('data', Buffer.alloc(20));
  assert.deepEqual(stream.acks, [150, 20], 'flowing again: credit returns immediately');
});

test('inbound data for an already destroyed socket is credited and dropped', () => {
  const { socket, stream } = setup();
  socket.destroyed = true;
  stream.emit('data', Buffer.alloc(7));
  assert.equal(socket.writes.length, 0);
  assert.deepEqual(stream.acks, [7]);
});

test('outbound data pauses the local socket until the stream drains', () => {
  const { socket, stream } = setup();
  stream.writeResult = false;
  socket.emit('data', Buffer.from('hello'));
  assert.equal(socket.paused, true);
  assert.equal(stream.writes.length, 1);

  stream.writeResult = true;
  stream.emit('drain');
  assert.equal(socket.paused, false);
});

test('a local socket close after a remote FIN still closes the gateway stream', () => {
  const { socket, stream } = setup();
  stream.emit('fin');
  assert.equal(socket.ended, true);
  assert.equal(socket.destroyed, false);

  socket.destroyed = true;
  socket.emit('close');
  assert.deepEqual(stream.closes, ['socket_closed']);
});

test('closing the stream discards held credit and destroys the socket', () => {
  const { socket, stream } = setup();
  socket.writeResult = false;
  stream.emit('data', Buffer.alloc(80));
  assert.deepEqual(stream.acks, []);

  stream.close('remote_close');
  assert.equal(socket.destroyed, true);
  socket.emit('drain');
  assert.deepEqual(stream.acks, [], 'stale drain must not credit a closed stream');
});

function listeners(socket, stream) {
  return {
    socket: ['data', 'end', 'error', 'close', 'drain'].map((e) => socket.listenerCount(e)),
    stream: ['data', 'fin', 'close', 'drain'].map((e) => stream.listenerCount(e)),
  };
}

test('a socket error closes the stream with socket_error and removes all bridge listeners', () => {
  const { socket, stream } = setup();
  assert.deepEqual(listeners(socket, stream), { socket: [1, 1, 1, 1, 0], stream: [1, 1, 1, 0] });

  socket.emit('error', new Error('ECONNRESET'));
  assert.deepEqual(stream.closes, ['socket_error']);
  assert.equal(socket.destroyed, true);
  assert.deepEqual(listeners(socket, stream), { socket: [0, 0, 0, 0, 0], stream: [0, 0, 0, 0] });
});

test('closing while inbound is paused removes the pending resume and drain listeners', () => {
  const { socket, stream } = setup();
  socket.writeResult = false;
  stream.emit('data', Buffer.alloc(80));
  assert.equal(socket.listenerCount('drain'), 1);
  stream.writeResult = false;
  socket.emit('data', Buffer.from('hello'));
  assert.equal(socket.paused, true);
  assert.equal(stream.listenerCount('drain'), 1, 'waiting for stream drain to resume the socket');

  stream.close('remote_close');
  assert.equal(socket.destroyed, true);
  assert.deepEqual(listeners(socket, stream), { socket: [0, 0, 0, 0, 0], stream: [0, 0, 0, 0] });
  // Nothing left behind can write or credit after cleanup.
  stream.emit('data', Buffer.alloc(10));
  socket.emit('drain');
  assert.equal(socket.writes.length, 1);
  assert.deepEqual(stream.acks, []);
});

test('a local socket close releases the stream and all bridge listeners', () => {
  const { socket, stream } = setup();
  socket.destroyed = true;
  socket.emit('close');
  assert.deepEqual(stream.closes, ['socket_closed']);
  assert.deepEqual(listeners(socket, stream), { socket: [0, 0, 0, 0, 0], stream: [0, 0, 0, 0] });
});
