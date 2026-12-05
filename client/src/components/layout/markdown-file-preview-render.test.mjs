import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsxForTest } from '../ui/tsx-test-helper.mjs';

// Render the actual component without store or network effects.
const componentUrl = new URL('./MarkdownFilePreview.tsx', import.meta.url).href;
const hookUrl = new URL('../messages/useFilePreview.ts', import.meta.url).href;
const filesystemUrl = new URL('../../api/filesystem.ts', import.meta.url).href;
const { default: MarkdownFilePreview } = await loadTsxForTest(componentUrl, new Map([
  [hookUrl, 'export const useFilePreview = () => async () => {};'],
  [filesystemUrl, 'export const readInlineImagePreviewSource = async () => {};'],
]));

const render = (content, line) => renderToStaticMarkup(React.createElement(MarkdownFilePreview, { content, sourcePath: 'D:/project/readme.md', line }));

test('a source line marks its rendered Markdown block or the block following a blank line', () => {
  const markdown = '# Title\n\nFirst line\nsecond line\n\n- Item one\n- Item two\n';
  assert.match(render(markdown, 4), /<p data-preview-source-line="3" data-preview-line-target="true">First line\nsecond line<\/p>/);
  assert.match(render(markdown, 5), /<li data-preview-source-line="6" data-preview-line-target="true">Item one<\/li>/);
  assert.match(render(markdown, 7), /<li data-preview-source-line="7" data-preview-line-target="true">Item two<\/li>/);
  assert.match(render(markdown, 8), /<li data-preview-source-line="7" data-preview-line-target="true">Item two<\/li>/);
  assert.match(render(markdown), /<h1 [^>]*data-preview-source-line="1">Title<\/h1>/);
  assert.doesNotMatch(render(markdown), /data-preview-line-target/);
});

test('rendered positions distinguish a table row and a fenced code block', () => {
  const markdown = '| Name |\n| --- |\n| First |\n| Second |\n\n```ts\nconst line = 1;\n```';
  const table = render(markdown, 4);
  assert.match(table, /<tr data-preview-source-line="4" data-preview-line-target="true"><td>Second<\/td><\/tr>/);
  assert.equal((table.match(/data-preview-line-target/g) ?? []).length, 1);
  assert.match(render(markdown, 7), /<pre data-preview-source-line="6" data-preview-code-first-line="7" data-preview-line-target="true"><code/);
  assert.match(render('## Example\n\n    plain\n    lines', 4), /<pre data-preview-source-line="3" data-preview-code-first-line="3" data-preview-line-target="true"><code/);
});

test('linked local images use exactly one interactive target, including reference-style images', () => {
  for (const markdown of ['[![封面](cover.png)](guide.md)', '[![封面][cover]](guide.md)\n\n[cover]: cover.png']) {
    const html = render(markdown);
    assert.equal((html.match(/<button\b/g) ?? []).length, 1, html);
    assert.match(html, /aria-description="D:\/project\/guide.md"/);
    assert.match(html, /封面/);
    assert.doesNotMatch(html, /查看图片/);
  }
});

test('linked external images render inside a single anchor, including reference-style images', () => {
  for (const markdown of [
    '[![封面](https://example.com/cover.png)](https://example.com/guide)',
    '[![封面][cover]](https://example.com/guide)\n\n[cover]: https://example.com/cover.png',
  ]) {
    const html = render(markdown);
    assert.equal((html.match(/<a\b/g) ?? []).length, 1, html);
    assert.doesNotMatch(html, /<button/);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.match(html, /<img[^>]*src="https:\/\/example\.com\/cover\.png"[^>]*alt="封面"/);
  }
});

test('standalone web images load lazily without a referrer and retain their open link', () => {
  const html = render('![封面](//example.com/cover.png)');
  assert.match(html, /<a[^>]*href="https:\/\/example\.com\/cover\.png"/);
  assert.match(html, /<img[^>]*loading="lazy"[^>]*referrerPolicy="no-referrer"/i);
});

test('standalone images retain file-opening behavior and unsafe links stay inert', () => {
  const html = render('![封面](assets/cover.png)\n\n[bad](javascript:alert)\n\n<script>alert(1)</script>');
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.match(html, /aria-description="D:\/project\/assets\/cover.png"/);
  assert.match(html, /查看图片：封面/);
  assert.doesNotMatch(html, /javascript:|<script/);
});

test('unsupported image URLs and raw HTML cannot start image loads', () => {
  const html = render('![本地协议](file:///image.png) ![脚本](javascript:alert) ![邮件](mailto:image@example.com)\n\n<img src="https://example.com/raw.png">');
  assert.doesNotMatch(html, /<(?:img|a|button)\b/);
  assert.match(html, /本地协议/);
});
