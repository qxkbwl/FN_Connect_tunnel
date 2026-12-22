'use strict';

// Bridge a local TCP socket to a tunnel ClientStream with proper half-close
// and backpressure in both directions.
function bridgeSocketToStream(socket, stream, log) {
  let socketEnded = false;
  let streamEnded = false;
  let outboundPaused = false;
  let inboundPaused = false;

  const client = stream.client;

  const cleanup = (reason) => {
    if (!socket.destroyed) socket.destroy();
    stream.close(reason);
  };

  socket.on('data', (chunk) => {
    const ok = stream.write(chunk);
    if (!ok && !outboundPaused) {
      // The tunnel cannot send yet (gateway credit / bounded queue): stop
      // reading from the local socket until the stream drains.
      outboundPaused = true;
      socket.pause();
      stream.once('drain', () => {
        outboundPaused = false;
        if (!socket.destroyed) socket.resume();
      });
    }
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
    if (socket.destroyed) return;
    if (!socket.write(bytes) && !inboundPaused) {
      // The local consumer is slow: pause the whole WS until it drains. All
      // streams share one socket, so the client keeps a pause counter.
      inboundPaused = true;
      client?._pauseInbound?.();
      socket.once('drain', () => {
        inboundPaused = false;
        client?._resumeInbound?.();
      });
    }
  });

  stream.on('fin', () => {
    streamEnded = true;
    if (!socket.destroyed) socket.end();
  });

  stream.on('close', (reason) => {
    if (inboundPaused) {
      inboundPaused = false;
      client?._resumeInbound?.();
    }
    if (!socket.destroyed) socket.destroy();
    log?.debug('stream.bridge_closed', { reason, socketEnded });
  });
}

module.exports = { bridgeSocketToStream };
