'use strict';

// Bridge a local TCP socket to a tunnel ClientStream with proper half-close
// and per-direction backpressure. Inbound backpressure is per stream: the
// consumer's credit is withheld until the local socket drains, so other
// streams and control frames on the same WebSocket keep flowing.
function bridgeSocketToStream(socket, stream, log) {
  let socketEnded = false;
  let outboundPaused = false;
  let inboundCreditHeld = 0;
  let drainListening = false;
  let resumeOnDrain = null;
  let detached = false;

  const flushInboundCredit = () => {
    if (inboundCreditHeld <= 0) return;
    const n = inboundCreditHeld;
    inboundCreditHeld = 0;
    stream.ackInbound?.(n);
  };

  function onDrain() {
    drainListening = false;
    flushInboundCredit();
  }

  // Remove every listener this bridge installed so a closed bridge never keeps
  // the socket/stream pair (or its buffers) alive through stale listeners.
  function detach() {
    if (detached) return;
    detached = true;
    socket.removeListener('data', onSocketData);
    socket.removeListener('end', onSocketEnd);
    socket.removeListener('error', onSocketError);
    socket.removeListener('close', onSocketClose);
    if (drainListening) {
      drainListening = false;
      socket.removeListener('drain', onDrain);
    }
    if (resumeOnDrain) {
      stream.removeListener('drain', resumeOnDrain);
      resumeOnDrain = null;
    }
    outboundPaused = false;
    stream.removeListener('data', onStreamData);
    stream.removeListener('fin', onStreamFin);
    stream.removeListener('close', onStreamClose);
  }

  function cleanup(reason) {
    detach();
    inboundCreditHeld = 0;
    if (!socket.destroyed) socket.destroy();
    stream.close(reason);
    log?.debug('stream.bridge_closed', { reason, socketEnded });
  }

  function onSocketData(chunk) {
    if (detached) return;
    const ok = stream.write(chunk);
    if (!ok && !outboundPaused) {
      // The tunnel cannot send yet (gateway credit / bounded queue): stop
      // reading from the local socket until the stream drains.
      outboundPaused = true;
      socket.pause();
      resumeOnDrain = () => {
        resumeOnDrain = null;
        outboundPaused = false;
        if (!socket.destroyed) socket.resume();
      };
      stream.once('drain', resumeOnDrain);
    }
  }

  function onSocketEnd() {
    socketEnded = true;
    stream.end(); // half-close toward the remote target
  }

  function onSocketError(err) {
    log?.warn('socket.error', { error: err.message });
    cleanup('socket_error');
  }

  function onSocketClose() {
    // Also when the remote FIN already arrived: a local abort/cancel must
    // release the gateway stream instead of leaving it to an idle timeout.
    stream.close('socket_closed');
  }

  function onStreamData(bytes) {
    if (detached) return;
    if (socket.destroyed) {
      stream.ackInbound?.(bytes.length);
      return;
    }
    inboundCreditHeld += bytes.length;
    let ok = true;
    try {
      ok = socket.write(bytes);
    } catch {
      ok = false;
      if (!socket.destroyed) socket.destroy();
    }
    if (socket.destroyed) {
      flushInboundCredit();
      return;
    }
    if (!ok && !drainListening) {
      drainListening = true;
      socket.once('drain', onDrain);
    } else if (ok && !drainListening) {
      flushInboundCredit();
    }
  }

  function onStreamFin() {
    if (!socket.destroyed) socket.end();
  }

  function onStreamClose(reason) {
    detach();
    inboundCreditHeld = 0;
    if (!socket.destroyed) socket.destroy();
    log?.debug('stream.bridge_closed', { reason, socketEnded });
  }

  socket.on('data', onSocketData);
  socket.on('end', onSocketEnd);
  socket.on('error', onSocketError);
  socket.on('close', onSocketClose);

  stream.on('data', onStreamData);
  stream.on('fin', onStreamFin);
  stream.on('close', onStreamClose);
}

module.exports = { bridgeSocketToStream };
