import assert from 'node:assert/strict';
import test from 'node:test';
import { ABSOLUTE_FILE_PATH_PATTERN, isMessageFileLink, parseMessageFileTarget } from './file-preview-path.ts';

test('explicit relative files need no extension, directories and traversals remain blocked', () => {
  for (const href of ['./LICENSE','./output/报告','./report%23v2.pdf','src/test.ts','D:/a.txt']) {
    assert.equal(isMessageFileLink(href, parseMessageFileTarget(href).path), true);
  }
  for (const href of ['#part','./','./output/','./%2E%2E/file.md']) {
    assert.equal(isMessageFileLink(href, parseMessageFileTarget(href).path), false);
  }
});

test('delivery links keep encoded hash characters but remove actual fragments', () => {
  assert.deepEqual(parseMessageFileTarget('./report%23v2.pdf#page=2'), { path: './report#v2.pdf' });
});

test('文件链接拆分行号并保留文件路径', () => {
  assert.deepEqual(parseMessageFileTarget('/D:/office/mili-studio/AGENTS.md:26'), { path: 'D:/office/mili-studio/AGENTS.md', line: 26 });
  assert.deepEqual(parseMessageFileTarget('/D:/office/%E5%85%AC%E4%BC%97%E5%8F%B7.md:39'), { path: 'D:/office/公众号.md', line: 39 });
  assert.deepEqual(parseMessageFileTarget('/workspace/README.md'), { path: '/workspace/README.md' });
  assert.deepEqual(parseMessageFileTarget('src/index.ts:0'), { path: 'src/index.ts', line: undefined });
});

test('消息中的纯文本绝对路径将行号留在同一个链接内', () => {
  const text = String.raw`修改了 D:\repo\AGENTS.md:26 和 /workspace/readme.md:39。`;
  assert.deepEqual(text.match(ABSOLUTE_FILE_PATH_PATTERN)?.map(parseMessageFileTarget), [
    { path: String.raw`D:\repo\AGENTS.md`, line: 26 },
    { path: '/workspace/readme.md', line: 39 },
  ]);
});
