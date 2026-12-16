import assert from 'node:assert/strict';
import test from 'node:test';
import { createThemeBootstrap, readThemeBootstrap, THEME_BOOTSTRAP_KEY, writeThemeBootstrap } from './theme-bootstrap.ts';

function memoryStorage(initial = new Map()) {
  return {
    values: initial,
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, value); },
  };
}

test('首屏镜像只保存三个公开外观维度', () => {
  const mirror = createThemeBootstrap({ basePreference: 'dark', colorStyle: 'aurora', textScale: 'large' });
  assert.deepEqual(mirror, { version: 2, basePreference: 'dark', colorStyle: 'aurora', textScale: 'large' });
  assert.equal(JSON.stringify(mirror).includes('background'), false);
});

test('首屏镜像安全读取并拒绝损坏或多余字段', () => {
  const storage = memoryStorage();
  writeThemeBootstrap({ basePreference: 'light', colorStyle: 'aurora', textScale: 'compact' }, storage);
  assert.deepEqual(readThemeBootstrap(storage), { version: 2, basePreference: 'light', colorStyle: 'aurora', textScale: 'compact' });
  storage.values.set(THEME_BOOTSTRAP_KEY, '{bad');
  assert.equal(readThemeBootstrap(storage), null);
  storage.values.set(THEME_BOOTSTRAP_KEY, JSON.stringify({ version: 2, basePreference: 'dark', colorStyle: 'aurora', textScale: 'large', assetId: 'private' }));
  assert.equal(readThemeBootstrap(storage), null);
});

test('登录页切换明暗时保留镜像的配色和字号', () => {
  const storage = memoryStorage();
  writeThemeBootstrap({ basePreference: 'system', colorStyle: 'pine', textScale: 'large' }, storage);
  writeThemeBootstrap({ ...readThemeBootstrap(storage), basePreference: 'light' }, storage);
  assert.deepEqual(readThemeBootstrap(storage), { version: 2, basePreference: 'light', colorStyle: 'pine', textScale: 'large' });
});

test('浏览器禁止访问本地存储时读写镜像可以降级', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('Storage blocked'); } });
    assert.equal(readThemeBootstrap(), null);
    assert.doesNotThrow(() => writeThemeBootstrap({ basePreference: 'dark', colorStyle: 'pine', textScale: 'large' }));
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});
