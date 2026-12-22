'use strict';

// Structured JSON-line logger. One object per line on stdout.
// Callers must never pass tokens, cookies, headers or payloads.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function maskDeviceId(deviceId) {
  const id = String(deviceId ?? '');
  if (id.length <= 5) return '***';
  return `${id.slice(0, 3)}***${id.slice(-2)}`;
}

function createLogger({ level = 'info', service = 'fn-tunnel-gateway', version = '0.0.0' } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function makeLogger(base) {
    function emit(lvl, event, fields = {}) {
      if (LEVELS[lvl] < threshold) return;
      const record = {
        timestamp: new Date().toISOString(),
        level: lvl,
        service,
        version,
        event,
        ...base,
        ...fields,
      };
      process.stdout.write(`${JSON.stringify(record)}\n`);
    }
    return {
      debug: (event, fields) => emit('debug', event, fields),
      info: (event, fields) => emit('info', event, fields),
      warn: (event, fields) => emit('warn', event, fields),
      error: (event, fields) => emit('error', event, fields),
      child: (fields) => makeLogger({ ...base, ...fields }),
    };
  }

  return makeLogger({});
}

module.exports = { createLogger, maskDeviceId };
