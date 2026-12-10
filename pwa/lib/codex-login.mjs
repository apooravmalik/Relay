// Owner-scoped "Connect Codex" for the PWA (RLY-029, assisted CLI path).
//
// Runs the official `codex login --device-auth` as the controller's own user,
// parses the verification link and one-time code from its output, and tracks one
// pending login at a time. Codex keeps the credential in its own CODEX_HOME;
// this module never reads, stores or logs tokens or the raw CLI output.
import { spawn } from 'node:child_process';

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const LINK = /https:\/\/[^\s"'<>]+/;
const CODE = /\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/;
const COMMAND_TIMEOUT_MS = 15000;
const LOGIN_TIMEOUT_MS = 16 * 60 * 1000;
const SAFE_HOSTS = new Set(['auth.openai.com', 'chatgpt.com']);

export class CodexLoginError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = 'CodexLoginError';
    this.status = status;
  }
}

function safeLink(text) {
  const match = LINK.exec(text);
  if (!match) return null;
  try {
    const url = new URL(match[0].replace(/[.,)]+$/, ''));
    return url.protocol === 'https:' && SAFE_HOSTS.has(url.hostname) ? url.href : null;
  } catch { return null; }
}

export class CodexLogin {
  constructor({ command = 'codex', spawnFn = spawn, env = process.env, now = Date.now, loginTimeoutMs = LOGIN_TIMEOUT_MS } = {}) {
    this.command = command;
    this.spawnFn = spawnFn;
    this.env = env;
    this.now = now;
    this.loginTimeoutMs = loginTimeoutMs;
    this.child = null;
    this.timer = null;
    this.cancelled = false;
    this.snapshot = { status: 'unknown' };
  }

  view() {
    const { status, verificationUrl, userCode, expiresAt, message } = this.snapshot;
    return { status, ...(verificationUrl && { verificationUrl }), ...(userCode && { userCode }), ...(expiresAt && { expiresAt }), ...(message && { message }) };
  }

  run(args, timeoutMs = COMMAND_TIMEOUT_MS) {
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      const done = (code) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ code, output: output.replace(ANSI, '') }); } };
      let child;
      try { child = this.spawnFn(this.command, args, { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { resolve({ code: -1, output: '' }); return; }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done(-1); }, timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk) => { output = `${output}${chunk}`.slice(-4096); });
      child.stderr?.on('data', (chunk) => { output = `${output}${chunk}`.slice(-4096); });
      child.on('error', () => done(-1));
      child.on('close', (code) => done(code ?? -1));
    });
  }

  async status() {
    if (this.snapshot.status === 'pending') return this.view();
    const { code, output } = await this.run(['login', 'status']);
    if (code === 0 && !/not logged in/i.test(output)) this.snapshot = { status: 'signed_in' };
    else if (code === -1) this.snapshot = { status: 'error', message: 'Codex could not be reached on this machine.' };
    else this.snapshot = { status: 'signed_out' };
    return this.view();
  }

  start() {
    if (this.snapshot.status === 'pending') return this.view();
    this.cancelled = false;
    this.snapshot = { status: 'pending', startedAt: this.now(), message: 'Starting Codex sign-in…' };
    let child;
    try {
      child = this.spawnFn(this.command, ['login', '--device-auth'], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      this.snapshot = { status: 'error', message: 'Codex could not be started on this machine.' };
      return this.view();
    }
    this.child = child;
    let buffer = '';
    const read = (chunk) => {
      buffer = `${buffer}${chunk}`.replace(ANSI, '').slice(-4096);
      if (this.child !== child || this.snapshot.status !== 'pending') return;
      const verificationUrl = this.snapshot.verificationUrl || safeLink(buffer);
      const userCode = this.snapshot.userCode || CODE.exec(buffer)?.[0];
      if (verificationUrl && userCode) {
        this.snapshot = { ...this.snapshot, verificationUrl, userCode, expiresAt: this.snapshot.expiresAt || this.now() + 15 * 60 * 1000, message: 'Open the link, sign in, and enter the code.' };
      }
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    this.timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, this.loginTimeoutMs);
    this.timer.unref?.();
    const finish = (code, failed) => {
      if (this.child !== child) return;
      clearTimeout(this.timer);
      this.child = null;
      if (this.cancelled) this.snapshot = { status: 'cancelled', message: 'Sign-in was cancelled.' };
      else if (!failed && code === 0) this.snapshot = { status: 'signed_in' };
      else this.snapshot = { status: 'error', message: /timed out/i.test(buffer) ? 'The code expired. Start again for a new one.' : 'Codex sign-in did not complete. Start again.' };
    };
    child.on('error', () => finish(-1, true));
    child.on('close', (code) => finish(code ?? -1, false));
    return this.view();
  }

  cancel() {
    if (this.snapshot.status !== 'pending' || !this.child) return this.view();
    this.cancelled = true;
    try { this.child.kill('SIGTERM'); } catch {}
    this.snapshot = { status: 'cancelled', message: 'Sign-in was cancelled.' };
    return this.view();
  }

  async logout() {
    if (this.snapshot.status === 'pending') throw new CodexLoginError('Cancel the pending sign-in first.');
    const { code } = await this.run(['logout']);
    this.snapshot = code === 0 ? { status: 'signed_out' } : { status: 'error', message: 'Codex sign-out failed.' };
    return this.view();
  }
}
