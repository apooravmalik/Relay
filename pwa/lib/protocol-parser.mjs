const MIB = 1024 * 1024;
export const DEFAULT_PROTOCOL_LIMIT = 16 * MIB;
export function protocolLimit(value = process.env.RELAY_CODEX_PROTOCOL_LIMIT_BYTES) {
  if (value === undefined || value === '') return DEFAULT_PROTOCOL_LIMIT;
  if (!/^[0-9]+$/.test(String(value))) throw new Error('Invalid RELAY_CODEX_PROTOCOL_LIMIT_BYTES.');
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1024 || limit > 64 * MIB) throw new Error('RELAY_CODEX_PROTOCOL_LIMIT_BYTES must be between 1024 and 67108864.');
  return limit;
}

// Copy incoming bytes into bounded slabs and scan only newly received bytes. The newline
// delimiter is excluded from the per-message limit.
export class ProtocolParser {
  constructor(limit, onMessage) { this.limit = limit; this.onMessage = onMessage; this.parts = []; this.size = 0; this.tail = null; this.tailSize = 0; }
  push(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const stop = end < 0 ? chunk.length : end;
      const size = this.size + stop - start;
      if (size > this.limit) throw Object.assign(new Error('Codex protocol message exceeded the configured limit.'), { code: 'PROTOCOL_OVERSIZE', size });
      // Fixed-size slabs bound metadata even when stdout arrives one byte at a time.
      let offset = start;
      while (offset < stop) {
        if (!this.tail || this.tailSize === this.tail.length) {
          this.tail = Buffer.allocUnsafe(Math.min(65536, this.limit - this.size));
          this.tailSize = 0;
          this.parts.push(this.tail);
        }
        const length = Math.min(stop - offset, this.tail.length - this.tailSize);
        chunk.copy(this.tail, this.tailSize, offset, offset + length);
        offset += length; this.tailSize += length; this.size += length;
      }
      if (end < 0) return;
      const bytes = Buffer.concat(this.parts, this.size);
      this.parts = []; this.size = 0; this.tail = null; this.tailSize = 0;
      let message;
      try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw Object.assign(new Error('Codex protocol message was malformed.'), { code: 'PROTOCOL_MALFORMED', size }); }
      const object = message && typeof message === 'object' && !Array.isArray(message);
      const method = object && typeof message.method === 'string' && message.method.length > 0;
      const id = object && Object.hasOwn(message, 'id') && (message.id === null || typeof message.id === 'string' || typeof message.id === 'number');
      const response = id && (Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'));
      if (!object || (Object.hasOwn(message, 'method') && !method) || (!method && !response)) {
        throw Object.assign(new Error('Codex protocol message was malformed.'), { code: 'PROTOCOL_MALFORMED', size });
      }
      this.onMessage(message);
      start = end + 1;
    }
  }
  finish() { if (this.size) throw Object.assign(new Error('Codex protocol stream ended mid-message.'), { code: 'PROTOCOL_TRUNCATED', size: this.size }); }
}
