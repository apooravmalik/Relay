import assert from 'node:assert/strict';
import test from 'node:test';
import { localPreviewPorts } from '../public/local-preview.js';

test('local preview detection accepts private localhost URLs and de-duplicates ports', () => {
  assert.deepEqual(localPreviewPorts('Open http://localhost:3000 and [http://127.0.0.1:3001](http://localhost:3000).'), [3000, 3001]);
});

test('local preview detection excludes privileged and invalid ports', () => {
  assert.deepEqual(localPreviewPorts('localhost:80 localhost:70000 localhost:3000'), [3000]);
});

import { localPreviewUrls, localPreviewUrl, previewTarget } from '../public/local-preview.js';

test('localhost detection preserves paths, query and fragments across Markdown and bare URLs', () => {
  assert.deepEqual(localPreviewUrls('`http://localhost:3051/dashboard?view=all#chart`, [app](http://127.0.0.1:5173/a?q=1#b) and http://[::1]:3000/hello').map((url) => url.href), [
    'http://localhost:3051/dashboard?view=all#chart', 'http://127.0.0.1:5173/a?q=1#b', 'http://[::1]:3000/hello',
  ]);
  assert.equal(previewTarget({ url: 'https://private.example:3051/base' }, new URL('http://localhost:3051/a?q=1#b')).url, 'https://private.example:3051/a?q=1#b');
});

test('preview detection rejects unrelated hosts, userinfo, prefixed names and invalid ports', () => {
  assert.deepEqual(localPreviewPorts('mylocalhost:3000 https://localhost:3000.evil http://evil/localhost:3001 user@localhost:3002 localhost:80 localhost:70000'), []);
  assert.equal(localPreviewUrl('http://localhost:3000@evil.test'), null);
  assert.throws(() => previewTarget({ url: 'javascript:alert(1)' }));
});

test('saved preview root aliases retain configured application base path', () => {
  assert.equal(previewTarget({ url: 'https://private.example:3301/configured/', saved: true }, new URL('http://localhost:3000/?q=1#top')).url, 'https://private.example:3301/configured/?q=1#top');
});
