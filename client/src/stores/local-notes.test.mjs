import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendNoteToDraft,
  LOCAL_NOTES_STORAGE_KEY,
  readStoredLocalNotes,
  removeImportedLocalNotes,
} from './local-notes.ts';
import { TEMPORARY_NOTES_LIMIT, TEMPORARY_NOTE_MAX_LENGTH } from '../../../server/src/contracts/temporary-notes.ts';

function createStorage(initialValue = null) {
  const values = new Map();
  if (initialValue !== null) values.set(LOCAL_NOTES_STORAGE_KEY, initialValue);
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

test('安全读取版本化便签并忽略损坏、空白和超量数据', () => {
  const validNotes = Array.from({ length: 12 }, (_, index) => ({
    id: `note-${index}`,
    content: index === 1 ? '   ' : String(index).repeat(600),
    createdAt: 100 + index,
    updatedAt: 200 + index,
  }));
  const storage = createStorage(JSON.stringify({ version: 1, notes: validNotes }));
  const notes = readStoredLocalNotes(storage);

  assert.equal(notes.length, TEMPORARY_NOTES_LIMIT);
  assert.equal(notes.some((note) => note.id === 'note-1'), false);
  assert.equal(notes[0].content.length, TEMPORARY_NOTE_MAX_LENGTH);
  assert.deepEqual(readStoredLocalNotes(createStorage('{bad json')), []);
  assert.deepEqual(readStoredLocalNotes(createStorage(JSON.stringify({ version: 2, notes: validNotes }))), []);
});

test('旧便签的异常时间稳定归一化，导入确认只移除已保存的原记录', () => {
  const damagedTime = { id: 'a', content: '原文', createdAt: -1, updatedAt: 0.5 };
  const tooLongId = { id: 'x'.repeat(129), content: '保留' };
  const blankAfterCut = { id: 'blank', content: ' '.repeat(TEMPORARY_NOTE_MAX_LENGTH) + '超出上限' };
  const storage = createStorage(JSON.stringify({ version: 1, notes: [damagedTime, tooLongId, blankAfterCut] }));
  const [ready] = readStoredLocalNotes(storage);
  assert.deepEqual(readStoredLocalNotes(storage), [{ id: 'a', content: '原文', createdAt: 0, updatedAt: 0 }]);
  assert.deepEqual(ready, { id: 'a', content: '原文', createdAt: 0, updatedAt: 0 });
  const changed = { ...damagedTime, content: '另一标签页的修改' };
  storage.setItem(LOCAL_NOTES_STORAGE_KEY, JSON.stringify({ version: 1, notes: [damagedTime, changed, tooLongId, blankAfterCut] }));
  removeImportedLocalNotes(new Map([[ready.id, ready]]), storage);
  assert.deepEqual(JSON.parse(storage.getItem(LOCAL_NOTES_STORAGE_KEY)).notes, [changed, tooLongId, blankAfterCut]);
});

test('便签内容按空行追加到当前输入草稿且不自动改变空内容', () => {
  assert.equal(appendNoteToDraft('', '  临时想法  '), '临时想法');
  assert.equal(appendNoteToDraft('已有问题', '临时想法'), '已有问题\n\n临时想法');
  assert.equal(appendNoteToDraft('已有问题', '   '), '已有问题');
});

test('访问浏览器存储被禁用时，旧便签读取与清理仍可安全返回', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('disabled'); } });
  try {
    assert.deepEqual(readStoredLocalNotes(), []);
    assert.doesNotThrow(() => removeImportedLocalNotes(new Map()));
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});
