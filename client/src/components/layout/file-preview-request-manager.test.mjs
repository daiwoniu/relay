import assert from 'node:assert/strict';
import test from 'node:test';
import { disposeFilePreviewTab, FilePreviewRequestManager } from './file-preview-request-manager.ts';

test('releases an unmanaged streamed image URL without revoking inline image data', t => {
  const released = [];
  t.mock.method(URL, 'revokeObjectURL', url => released.push(url));
  disposeFilePreviewTab({ id: 'unmanaged-file', imageUrl: 'blob:large-image' });
  disposeFilePreviewTab({ id: 'inline-file', imageUrl: 'data:image/png;base64,AA==' });
  assert.deepEqual(released, ['blob:large-image']);
});

test('configuration refresh retains the visible PDF until replacement and releases URLs exactly once', () => {
  const released = [];
  const manager = new FilePreviewRequestManager(() => {}, url => released.push(url));
  const old = manager.begin('file'); manager.trackObjectUrl('file', old.generation, 'blob:old');
  const next = manager.begin('file', { retainObjectUrls: true });
  assert.equal(old.signal.aborted, true); assert.deepEqual(released, []);
  manager.replaceObjectUrls('file', old.generation, 'blob:stale'); assert.deepEqual(released, []);
  manager.replaceObjectUrls('file', next.generation, 'blob:new'); assert.deepEqual(released, ['blob:old']);
  manager.dispose('file'); assert.deepEqual(released, ['blob:old', 'blob:new']);
});

test('同一标签重新加载会取消旧 generation', () => {
  const manager = new FilePreviewRequestManager();
  const first = manager.begin('tab-1');
  const second = manager.begin('tab-1');
  assert.equal(first.signal.aborted, true);
  assert.equal(manager.isCurrent('tab-1', first.generation), false);
  assert.equal(manager.isCurrent('tab-1', second.generation), true);
});

test('关闭标签释放令牌、Blob URL 与进行中请求', () => {
  const tokens = [];
  const urls = [];
  const manager = new FilePreviewRequestManager((token) => tokens.push(token), (url) => urls.push(url));
  const request = manager.begin('tab-1');
  assert.equal(manager.trackAccessToken('tab-1', request.generation, 'token-1'), true);
  assert.equal(manager.trackObjectUrl('tab-1', request.generation, 'blob:preview-1'), true);
  manager.dispose('tab-1');
  assert.equal(request.signal.aborted, true);
  assert.deepEqual(tokens, ['token-1']);
  assert.deepEqual(urls, ['blob:preview-1']);
});

test('旧 generation 不能登记新资源', () => {
  const manager = new FilePreviewRequestManager();
  const first = manager.begin('tab-1');
  manager.begin('tab-1');
  assert.equal(manager.trackAccessToken('tab-1', first.generation, 'stale-token'), false);
  assert.equal(manager.trackObjectUrl('tab-1', first.generation, 'blob:stale'), false);
});

test('标签 dispose 后复用仍提升 generation', () => {
  const manager = new FilePreviewRequestManager();
  const first = manager.begin('tab-1');
  manager.dispose('tab-1');
  const second = manager.begin('tab-1');
  assert.equal(second.generation, first.generation + 1);
  assert.equal(manager.isCurrent('tab-1', first.generation), false);
});

test('刷新保留文件授权、释放旧预览并拒绝关闭后的迟到结果', () => {
  const tokens = [];
  const urls = [];
  const manager = new FilePreviewRequestManager((value) => tokens.push(value), (value) => urls.push(value));
  const initial = manager.begin('file');
  manager.trackAccessToken('file', initial.generation, 'file-token');
  manager.trackObjectUrl('file', initial.generation, 'blob:old');
  const refresh = manager.begin('file', { retainAccessToken: true });
  assert.equal(initial.signal.aborted, true);
  assert.deepEqual(tokens, []);
  assert.deepEqual(urls, ['blob:old']);
  manager.trackObjectUrl('file', refresh.generation, 'blob:new');
  manager.dispose('file');
  assert.equal(refresh.signal.aborted, true);
  assert.equal(manager.isCurrent('file', refresh.generation), false);
  assert.equal(manager.trackObjectUrl('file', refresh.generation, 'blob:late'), false);
  assert.deepEqual(tokens, ['file-token']);
  assert.deepEqual(urls, ['blob:old', 'blob:new']);
});
