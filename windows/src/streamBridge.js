'use strict';

// Bridge a local TCP socket to a tunnel ClientStream with proper half-close.
function bridgeSocketToStream(socket, stream, log) {
  let socketEnded = false;
  let streamEnded = false;

  const cleanup = (reason) => {
    if (!socket.destroyed) socket.destroy();
    stream.close(reason);
  };

  socket.on('data', (chunk) => {
    stream.write(chunk);
  });

  socket.on('end', () => {
    socketEnded = true;
    stream.end(); // half-close toward the remote target
  });

  socket.on('error', (err) => {
    log?.warn('socket.error', { error: err.message });
    cleanup('socket_error');
  });

  socket.on('close', () => {
    if (!streamEnded) stream.close('socket_closed');
  });

  stream.on('data', (bytes) => {
    if (!socket.destroyed) {
      const ok = socket.write(bytes);
      if (!ok) {
        socket.once('drain', () => {});
      }
    }
  });

  stream.on('fin', () => {
    streamEnded = true;
    if (!socket.destroyed) socket.end();
  });

  stream.on('close', (reason) => {
    if (!socket.destroyed) socket.destroy();
    log?.debug('stream.bridge_closed', { reason, socketEnded });
  });
}

module.exports = { bridgeSocketToStream };
