'use strict';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// Mask a device id or token so logs never carry a usable secret.
function mask(value) {
  const s = String(value ?? '');
  if (s.length <= 6) return '***';
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}

class Logger {
  constructor(level = 'info', fields = {}) {
    this.level = LEVELS[level] ?? LEVELS.info;
    this.fields = fields;
  }

  child(fields = {}) {
    const l = new Logger('info', { ...this.fields, ...fields });
    l.level = this.level;
    return l;
  }

  write(level, event, data = {}) {
    if ((LEVELS[level] ?? 20) < this.level) return;
    const record = {
      timestamp: new Date().toISOString(),
      side: 'windows',
      event,
      ...this.fields,
      ...data,
    };
    if (record.deviceId) record.deviceId = mask(record.deviceId);
    try {
      process.stdout.write(JSON.stringify(record) + '\n');
    } catch {
      // Logging must never throw into the data path.
    }
  }

  debug(event, data) { this.write('debug', event, data); }
  info(event, data) { this.write('info', event, data); }
  warn(event, data) { this.write('warn', event, data); }
  error(event, data) { this.write('error', event, data); }
}

module.exports = { Logger, LEVELS, mask };
