import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMarkdown } from '../public/markdown.js';

test('Markdown parser keeps chat structure without interpreting raw HTML', () => {
  assert.deepEqual(parseMarkdown('# Result\n\n- **Tests:** passed\n- [Preview](https://relay.example.ts.net:3000/)\n\n| Check | Result |\n| --- | --- |\n| Build | Passed |\n\n```sh\nnpm test\n```\n\n<script>alert(1)</script>'), [
    { type: 'heading', level: 1, text: 'Result' },
    { type: 'list', ordered: false, items: ['**Tests:** passed', '[Preview](https://relay.example.ts.net:3000/)'] },
    { type: 'table', headers: ['Check', 'Result'], rows: [['Build', 'Passed']] },
    { type: 'code', language: 'sh', text: 'npm test' },
    { type: 'paragraph', text: '<script>alert(1)</script>' },
  ]);
});

// Minimal DOM surface used by the renderer, to exercise actual rendered output.
class Node {
  constructor(tag, text = '') { this.tag = tag; this.textContent = text; this.children = []; this.dataset = {}; this.listeners = {}; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
}
function descendants(node) { return [node, ...node.children.flatMap(descendants)]; }

test('file links render safely across streaming updates and activate the workspace callback', async () => {
  const { renderMarkdown } = await import('../public/markdown.js');
  const previous = globalThis.document;
  globalThis.document = { createElement: (tag) => new Node(tag), createTextNode: (text) => new Node('#text', text) };
  try {
    const container = new Node('div'), opened = [];
    const options = { workspaceRoot: '/home/relay/Relay', onOpenFile: (path) => opened.push(path) };
    const partial = 'See [the first-push guide](/home/relay/Relay/docs/MANAGED';
    renderMarkdown(container, partial, options);
    assert.equal(descendants(container).filter((node) => node.tag === 'a').length, 0);
    renderMarkdown(container, partial + 'FIRSTPUSH.md).\n\n- `docs/guide.md:12`\n- [Spaced](<docs/My Guide.md>)\n- [Web](https://example.com/)\n- [Unsafe](javascript:alert)\n- [Outside](/etc/passwd)\n\n```sh\ncat docs/guide.md\n```', options);
    const links = descendants(container).filter((node) => node.tag === 'a');
    assert.deepEqual(links.map((node) => node.dataset.workspaceFile), ['docs/MANAGEDFIRSTPUSH.md', 'docs/guide.md', 'docs/My Guide.md', undefined]);
    assert.equal(links[0].textContent, 'the first-push guide');
    assert.equal(links[1].children[0].tag, 'code');
    assert.equal(links[3].target, '_blank');
    let prevented = false, stopped = false;
    links[0].listeners.click({ preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert.deepEqual(opened, ['docs/MANAGEDFIRSTPUSH.md']);
    assert.ok(prevented && stopped);
    assert.equal(descendants(container).find((node) => node.tag === 'pre').children[0].textContent, 'cat docs/guide.md');
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
