import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveWorkspaceFile } from '../public/file-links.js';

const root = '/home/relay/Relay';
test('file references resolve against the selected workspace', () => {
  for (const reference of [
    `${root}/docs/MANAGEDFIRSTPUSH.md`, 'docs/MANAGEDFIRSTPUSH.md',
    './docs/MANAGEDFIRSTPUSH.md', 'docs/../docs/MANAGEDFIRSTPUSH.md',
    'docs/MANAGEDFIRSTPUSH.md:12:3', 'docs/MANAGEDFIRSTPUSH.md#L12-L20',
  ]) assert.equal(resolveWorkspaceFile(reference, root), 'docs/MANAGEDFIRSTPUSH.md', reference);
  assert.equal(resolveWorkspaceFile('<docs/My Guide.md>', root), 'docs/My Guide.md');
  assert.equal(resolveWorkspaceFile('docs/My%20Guide.md', root), 'docs/My Guide.md');
  assert.equal(resolveWorkspaceFile('README.md', root), 'README.md');
  assert.equal(resolveWorkspaceFile('README.md:12:3', root), 'README.md');
  assert.equal(resolveWorkspaceFile('README.md', root, { inlineCode: true }), null);
  assert.equal(resolveWorkspaceFile('docs/guide.md', root, { inlineCode: true }), 'docs/guide.md');
});

test('untrusted references cannot resolve outside the workspace or become executable URLs', () => {
  for (const reference of [
    '/etc/passwd', `${root}-other/file.md`, `${root}/../private/file.md`,
    '../file.md', 'docs/../../file.md', '%2e%2e/private.md', '//example.com/a',
    'https://example.com/a', 'javascript:alert(1)', 'data:text/html,hello',
    'file:///etc/passwd', 'docs\\file.md', 'docs/%00file.md', 'docs/%ZZ.md',
    'docs/file.md?query=1', '', '.', 'docs/',
  ]) assert.equal(resolveWorkspaceFile(reference, root), null, reference);
  assert.equal(resolveWorkspaceFile('docs/guide.md', undefined), null);
});
