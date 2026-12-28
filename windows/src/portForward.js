'use strict';

const net = require('node:net');
const { bridgeSocketToStream } = require('./streamBridge');

// Local TCP listener that maps every accepted connection to a remote target
// through the tunnel (e.g. 127.0.0.1:13389 -> 192.168.1.10:3389).
function createPortForward({ listen, target, client, log }) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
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

    let opened = false;
    // If the local peer hangs up while the gateway is still dialing, release
    // the stream instead of leaking it until the WebSocket closes.
    const onEarlyClose = () => {
      if (!opened) stream.close('client_closed');
    };
    socket.once('close', onEarlyClose);
    stream.on('open', () => {
      opened = true;
      socket.removeListener('close', onEarlyClose);
      bridgeSocketToStream(socket, stream, log);
    });
    stream.on('open-error', (reason) => {
      socket.removeListener('close', onEarlyClose);
      log.warn('forward.open_error', { reason });
      socket.destroy();
    });
    stream.on('close', (reason) => {
      // A stream that dies before 'open' (websocket dropped, open timeout)
      // must not leave the accepted socket waiting with no reply.
      if (opened || socket.destroyed) return;
      socket.removeListener('close', onEarlyClose);
      log.warn('forward.stream_closed', { reason });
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
      return new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) {
          try { socket.destroy(); } catch {}
        }
        sockets.clear();
      });
    },
  };
}

module.exports = { createPortForward };
