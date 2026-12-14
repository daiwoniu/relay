import test from 'node:test';
import assert from 'node:assert/strict';
import { readProcessView, rememberProcessView } from './process-view-preference.ts';

test('视图记忆隔离账号，匿名和禁用存储场景使用精简视图', () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map();
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
    } });
    rememberProcessView('a', 'time');
    rememberProcessView('b', 'category');
    rememberProcessView(null, 'time');
    assert.equal(values.size, 2);
    assert.equal(readProcessView('a'), 'time');
    assert.equal(readProcessView('b'), 'category');
    assert.equal(readProcessView(null), 'list');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
    rememberProcessView('a', 'category');
    assert.equal(readProcessView('a'), 'list');
  } finally {
    if (prior) Object.defineProperty(globalThis, 'localStorage', prior);
    else delete globalThis.localStorage;
  }
});
