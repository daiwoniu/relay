import assert from 'node:assert/strict';
import test from 'node:test';
import { nextSessionFileSort, sortSessionFiles } from './session-file-sort.ts';

const files = [
  { path: 'c/item2.js', changeType: 'modified', size: 20, changedAt: 30 },
  { path: 'b/item10.txt', changeType: 'added', size: 0, changedAt: 20 },
  { path: 'a/item1.js', changeType: 'deleted' },
  { path: 'd/file.txt', changeType: 'added', size: 100, changedAt: 10 },
];

test('同项升序、降序、默认循环，换项总是升序', () => {
  const nameUp = nextSessionFileSort(null, 'name');
  const nameDown = nextSessionFileSort(nameUp, 'name');
  assert.deepEqual(nameUp, { field: 'name', direction: 'asc' });
  assert.deepEqual(nameDown, { field: 'name', direction: 'desc' });
  assert.equal(nextSessionFileSort(nameDown, 'name'), null);
  assert.deepEqual(nextSessionFileSort(nameDown, 'path'), { field: 'path', direction: 'asc' });
  assert.deepEqual(nextSessionFileSort(nextSessionFileSort(nameDown, 'path'), 'name'), nameUp);
});

test('六个字段各按其含义排序，默认和同值保留原顺序', () => {
  const asc = field => sortSessionFiles(files, { field, direction: 'asc' });
  assert.deepEqual(asc('change'), [files[1], files[3], files[0], files[2]]);
  assert.deepEqual(asc('name'), [files[3], files[2], files[0], files[1]]);
  assert.deepEqual(asc('path'), [files[2], files[1], files[0], files[3]]);
  assert.deepEqual(asc('type'), [files[0], files[2], files[1], files[3]]);
  assert.deepEqual(asc('size'), [files[1], files[0], files[3], files[2]]);
  assert.deepEqual(asc('time'), [files[3], files[1], files[0], files[2]]);
  assert.deepEqual(sortSessionFiles(files, { field: 'size', direction: 'desc' }), [files[3], files[0], files[1], files[2]]);
  assert.deepEqual(sortSessionFiles(files, { field: 'time', direction: 'desc' }), [files[0], files[1], files[3], files[2]]);
  assert.equal(sortSessionFiles(files, null), files);
});
