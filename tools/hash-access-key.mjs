#!/usr/bin/env node
// Prints an scrypt access-key record for RELAY_ACCESS_KEY_FILE.
// The key is read from stdin only (never argv or env) and is never printed.
//   printf '%s' "$KEY" | node tools/hash-access-key.mjs > access-key.record
// On a terminal, the key is read without echo.
import { hashAccessKey } from '../pwa/lib/access-key.mjs';

const MIN_KEY_LENGTH = 16;

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function readPiped() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')));
    process.stdin.on('error', reject);
  });
}

function readHidden() {
  return new Promise((resolve) => {
    process.stderr.write('Access key (input hidden): ');
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    let value = '';
    const onData = (text) => {
      for (const char of text) {
        if (char === '\u0003') { process.stdin.setRawMode(false); process.stderr.write('\n'); process.exit(130); }
        if (char === '\r' || char === '\n' || char === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.off('data', onData);
          process.stdin.pause();
          process.stderr.write('\n');
          return resolve(value);
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    process.stdin.on('data', onData);
    process.stdin.resume();
  });
}

if (process.argv.length > 2) fail('hash-access-key takes no arguments. Pipe the key on stdin.', 2);
const key = process.stdin.isTTY ? await readHidden() : await readPiped();
if (key.length < MIN_KEY_LENGTH) fail(`Access key must be at least ${MIN_KEY_LENGTH} characters.`);
process.stdout.write(`${await hashAccessKey(key)}\n`);
