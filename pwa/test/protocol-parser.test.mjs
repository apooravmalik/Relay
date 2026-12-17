import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolParser, protocolLimit } from '../lib/protocol-parser.mjs';

const MiB = 1024 * 1024;
function message(size) { return Buffer.from(`{"id":1,"result":"${'a'.repeat(size - 20)}"}`); }
test('individual byte limits include the exact boundary', () => {
  for (const size of [1023, 1024, 1025]) {
    const found = []; const parser = new ProtocolParser(1024, x => found.push(x));
    if (size > 1024) assert.throws(() => parser.push(Buffer.concat([message(size), Buffer.from('\n')])), { code: 'PROTOCOL_OVERSIZE' });
    else { parser.push(Buffer.concat([message(size), Buffer.from('\n')])); assert.equal(found.length, 1); }
  }
});
test('large messages and aggregate independent messages', () => {
  for (const size of [2, 8, 16]) { let count = 0; const p = new ProtocolParser(16 * MiB, () => count++); const b = message(size * MiB); for (let i = 0; i < b.length; i += 65536) p.push(b.subarray(i, i + 65536)); p.push(Buffer.from('\n')); assert.equal(count, 1); }
  const p = new ProtocolParser(16 * MiB, () => {}); assert.throws(() => p.push(message(32 * MiB)), { code: 'PROTOCOL_OVERSIZE' });
  let count = 0; const q = new ProtocolParser(1024, () => count++); q.push(Buffer.concat([message(900), Buffer.from('\n'), message(900), Buffer.from('\n')])); assert.equal(count, 2);
});
test('fragmented UTF-8, malformed and truncated messages', () => {
  const found = []; const p = new ProtocolParser(1024, x => found.push(x));
  for (const byte of Buffer.from('{"method":"😀"}\n')) p.push(Buffer.from([byte]));
  assert.equal(found[0].method, '😀');
  assert.throws(() => new ProtocolParser(1024, () => {}).push(Buffer.from('{no}\n')), { code: 'PROTOCOL_MALFORMED' });
  assert.throws(() => new ProtocolParser(1024, () => {}).push(Buffer.from('{}\n')), { code: 'PROTOCOL_MALFORMED' });
  assert.throws(() => new ProtocolParser(1024, () => {}).push(Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125, 10])), { code: 'PROTOCOL_MALFORMED' });
  const q = new ProtocolParser(1024, () => {}); q.push(Buffer.from('{')); assert.throws(() => q.finish(), { code: 'PROTOCOL_TRUNCATED' });
});
test('configuration is bounded', () => { assert.equal(protocolLimit('16777216'), 16 * MiB); assert.throws(() => protocolLimit('1')); assert.throws(() => protocolLimit('67108865')); });
test('tiny fragments do not create an unbounded list of buffers', () => {
  let result; const parser = new ProtocolParser(1024 * 1024, value => { result = value; });
  const bytes = message(128 * 1024);
  for (let i = 0; i < bytes.length; i++) parser.push(bytes.subarray(i, i + 1));
  assert.ok(parser.parts.length <= 2);
  parser.push(Buffer.from('\n'));
  assert.equal(result.result.length, bytes.length - 20);
});
