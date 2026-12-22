'use strict';

const net = require('node:net');
const { bridgeSocketToStream } = require('./streamBridge');

// Local TCP listener that maps every accepted connection to a remote target
// through the tunnel (e.g. 127.0.0.1:13389 -> 192.168.1.10:3389).
function createPortForward({ listen, target, client, log }) {
  const server = net.createServer((socket) => {
    log.info('forward.accept', { listen: `${listen.host}:${listen.port}`, target: `${target.host}:${target.port}` });
    socket.on('error', (err) => log.warn('forward.socket_error', { error: err.message }));

    let stream;
    try {
      stream = client.openStream({ host: target.host, port: target.port });
    } catch (err) {
      log.warn('forward.open_failed', { error: err.message });
      socket.destroy();
      return;
    }

    stream.on('open', () => bridgeSocketToStream(socket, stream, log));
    stream.on('open-error', (reason) => {
      log.warn('forward.open_error', { reason });
      socket.destroy();
    });
  });

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listen.port, listen.host, () => {
          server.removeListener('error', reject);
          log.info('forward.listening', { address: `${listen.host}:${listen.port}`, target: `${target.host}:${target.port}` });
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createPortForward };
