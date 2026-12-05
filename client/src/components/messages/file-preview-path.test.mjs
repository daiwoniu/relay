import assert from 'node:assert/strict';
import test from 'node:test';
import { ABSOLUTE_FILE_PATH_PATTERN, parseMessageFileTarget } from './file-preview-path.ts';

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
