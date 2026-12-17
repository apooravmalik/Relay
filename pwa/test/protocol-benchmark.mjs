// Run with node --expose-gc pwa/test/protocol-benchmark.mjs <MiB>.
import { performance } from 'node:perf_hooks';
import { ProtocolParser } from '../lib/protocol-parser.mjs';
const mib = Number(process.argv[2]);
if (![2, 8, 16].includes(mib)) throw new Error('Choose 2, 8 or 16 MiB.');
const size = mib * 1024 * 1024;
const prefix = Buffer.from('{"method":"benchmark","output":"'), suffix = Buffer.from('"}\n');
const chunk = Buffer.alloc(65536, 120);
global.gc?.();
const baseline = process.memoryUsage();
let result;
const parser = new ProtocolParser(16 * 1024 * 1024, value => { result = value; });
const started = performance.now();
parser.push(prefix);
let remaining = size - prefix.length - suffix.length + 1;
while (remaining) { const length = Math.min(remaining, chunk.length); parser.push(chunk.subarray(0, length)); remaining -= length; }
const buffered = process.memoryUsage();
parser.push(suffix);
const finished = performance.now();
if (result.output.length !== size - prefix.length - suffix.length + 1) throw new Error('Output mismatch');
console.log(JSON.stringify({ mib, elapsedMs: +(finished - started).toFixed(1), baselineRss: baseline.rss, bufferedRss: buffered.rss, peakRss: process.resourceUsage().maxRSS * 1024, bufferedExternal: buffered.external - baseline.external }));
