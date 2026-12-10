#!/usr/bin/env node
// Writes the access-key partition file: JSON { "partition_id", "salt" } where
// partition_id = sha256 hex of (trimmed machine-id content + salt), no separator.
// The salt is read from a file so it never appears in argv or shell history.
//   node tools/make-partition-file.mjs <salt-file> <output-file> [machine-id-file]
// machine-id-file defaults to /etc/machine-id. The output is written with mode
// 0644. Ownership is not changed: the operator must `chown root:root` it, or
// access-key startup refuses with PARTITION_FILE_OWNER. Prints the output path only.
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { DEFAULT_MACHINE_ID_FILE, partitionIdFor } from '../pwa/lib/access-key.mjs';

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length < 2 || args.length > 3) fail('Usage: make-partition-file.mjs <salt-file> <output-file> [machine-id-file]', 2);
const [saltFile, outputFile, machineIdFile = DEFAULT_MACHINE_ID_FILE] = args;

let salt, machineId;
try { salt = readFileSync(saltFile, 'utf8').trim(); } catch { fail('Salt file could not be read.'); }
if (!salt) fail('Salt file is empty.');
try { machineId = readFileSync(machineIdFile, 'utf8').trim(); } catch { fail('Machine ID file could not be read.'); }
if (!machineId) fail('Machine ID file is empty.');

const body = `${JSON.stringify({ partition_id: partitionIdFor(machineId, salt), salt })}\n`;
try {
  writeFileSync(outputFile, body, { mode: 0o644 });
  chmodSync(outputFile, 0o644);
} catch { fail('Partition file could not be written.'); }
process.stdout.write(`${outputFile}\n`);
