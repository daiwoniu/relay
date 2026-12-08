import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import React from 'react';
import { FilePreviewRequestManager } from './file-preview-request-manager.ts';

const require = createRequire(import.meta.url);
const entry = fileURLToPath(new URL('./RightPanel.tsx', import.meta.url));
const boundaries = {
  '../../stores/chat': 'store', '../ui/ConfirmDialog': 'ui', '../ui/Tooltip': 'ui',
  '../ui/OverlayProvider': 'overlay',
  './useHtmlPreviewDocument': 'html-preview-hook',
  './RightPanelContent': 'content', './html-preview-document': 'html',
  './file-preview-request-manager': 'requests',
  '../settings/PreviewSettings': 'ui', '../../stores/preview-preferences': 'preferences',
};
const bundle = (await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
  jsx: 'automatic', write: false, external: ['react', 'react/jsx-runtime', 'react-dom'],
  plugins: [{ name: 'component-boundaries', setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      const importer = args.importer.replaceAll('\\', '/');
      const forPanel = importer === entry.replaceAll('\\', '/');
      const forPreviewAccess = importer.endsWith('/preview-file-access.ts') && args.path === './file-preview-request-manager';
      if ((forPanel || forPreviewAccess) && boundaries[args.path]) return { path: `fixture:${boundaries[args.path]}`, external: true };
    });
  } }],
})).outputFiles[0].text;

function harness(t) {
  const tab = { id: 'file', title: 'D:/fixture/file.txt', content: 'original preview', loading: false };
  const requests = new FilePreviewRequestManager();
  const preferences = { revision: 0, loaded: true, userId: 'owner' };
  requests.begin(tab.id);
  const slots = [], effects = [], pending = [], saved = [], windowListeners = new Map();
  let cursor = 0;
  const originals = Object.fromEntries(['window', 'document', 'MutationObserver'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.window = { innerWidth: 1280, innerHeight: 900,
    addEventListener(type, fn) { windowListeners.set(type, fn); },
    removeEventListener(type, fn) { if (windowListeners.get(type) === fn) windowListeners.delete(type); },
    matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ getPropertyValue: () => '' }) };
  globalThis.document = { documentElement: {}, body: { style: {}, appendChild() {} }, getElementById: () => null, createElement: () => ({ click() { saved.push(this.download); }, remove() {} }) };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  t.mock.method(URL, 'createObjectURL', () => 'blob:download');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise(resolve => pending.push({ url, signal: options.signal, resolve })));
  const store = { rightPanelTabs: [tab], rightPanelPinned: false, hideCount: 0,
    setRightPanelWidth() {}, hideRightPanel() { store.hideCount++; }, toggleRightPanelPinned() {},
    closeAllRightPanelTabs() { store.rightPanelTabs = []; }, updateRightPanelTab(id, update) { const item = store.rightPanelTabs.find(tab => tab.id === id); if (!item) return false; Object.assign(item, update); return true; },
  };
  const useChatStore = selector => selector(store);
  useChatStore.getState = () => store;
  const hooks = { ...React,
    useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
    useState(value) { const i = cursor++; slots[i] ??= { value: typeof value === 'function' ? value() : value }; return [slots[i].value, next => { slots[i].value = typeof next === 'function' ? next(slots[i].value) : next; }]; },
    useMemo(fn) { cursor++; return fn(); }, useCallback(fn) { cursor++; return fn; },
    useEffect(fn, deps) { const i = cursor++, old = slots[i]; if (!old || deps.some((dep, index) => dep !== old.deps[index])) { slots[i] = { deps, cleanup: old?.cleanup }; effects.push(() => { slots[i].cleanup?.(); slots[i].cleanup = fn(); }); } },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const Content = () => null;
  const fixtures = {
    'fixture:store': { useChatStore }, 'fixture:ui': { __esModule: true, default: () => null },
    'fixture:content': { __esModule: true, default: Content, getFileName: p => p.split('/').pop() },
    'fixture:overlay': { useOverlay: () => ({ closeAllOverlays() {}, closeOverlay() {}, openOverlay() {} }) },
    'fixture:html-preview-hook': { useHtmlPreviewDocument: () => ({ sandboxedHtmlDocument: '', pending: false }) },
    'fixture:requests': { filePreviewRequestManager: requests },
    'fixture:preferences': { usePreviewPreferences: selector => selector(preferences), getEffectivePreviewPreferences: () => ({ image: { maxDimension: 2048, qualityPercent: 82 } }) },
    'fixture:html': {},
  };
  const compiled = { exports: {} };
  new Function('require', 'module', 'exports', bundle)(name => name === 'react' ? hooks : fixtures[name] || require(name), compiled, compiled.exports);
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return null;
    if (predicate(node)) return node.props;
    for (const child of [node.props?.children].flat(Infinity)) { const found = find(child, predicate); if (found) return found; }
    return null;
  };
  let latestTree;
  const render = (panelVisible = true, options = {}) => {
    cursor = 0;
    latestTree = compiled.exports.default({ tabs: store.rightPanelTabs, activeTabId: store.rightPanelTabs[0]?.id ?? null,
      panelVisible, width: 500, onClose() {}, onSelectTab() {},
      onCloseTab(id) { store.rightPanelTabs = store.rightPanelTabs.filter(item => item.id !== id); requests.dispose(id); },
      ...options,
    });
    for (const effect of effects.splice(0)) effect();
    return find(latestTree, node => node.props?.tabs === store.rightPanelTabs && typeof node.props?.onDownload === 'function');
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  t.after(async () => {
    for (const slot of slots) slot?.cleanup?.();
    requests.disposeAll();
    for (const item of pending) item.resolve(new Response('cleanup'));
    await settle();
    for (const [key, descriptor] of Object.entries(originals)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  });
  const dialog = () => find(latestTree, node => node.props?.title === '文件下载失败' && node.props?.confirmLabel === '知道了');
  return { tab, requests, pending, saved, render, settle, dialog, store, preferences, escape: () => windowListeners.get('keydown')?.({ key: 'Escape' }) };
}

test('会话清单在宽面板保留，窄面板直接打开文件或重选同一标签时回到预览', t => {
  const h = harness(t);
  let hidden = 0;
  const sessionChanges = { id: 'changes', open: true, onHide: () => { hidden++; }, onToggle() {} };
  const wide = h.render(true, { width: 780, fileOpenVersion: 1, sessionChanges });
  assert.equal(wide.activeTab.id, h.tab.id);
  assert.equal(wide.sessionChanges.compact, false);
  h.render(true, { width: 780, fileOpenVersion: 2, sessionChanges });
  assert.equal(hidden, 0);
  const narrow = h.render(true, { width: 420, fileOpenVersion: 2, sessionChanges });
  assert.equal(narrow.activeTab, undefined);
  assert.equal(narrow.sessionChanges.compact, true);
  assert.equal(hidden, 0);
  h.render(true, { width: 420, fileOpenVersion: 3, sessionChanges });
  assert.equal(hidden, 1);
  const returned = h.render(true, { width: 420, fileOpenVersion: 3, sessionChanges: { ...sessionChanges, open: false } });
  assert.equal(returned.activeTab.id, h.tab.id);
  assert.equal(hidden, 1);
});

test('closing and reopening the preview collapses settings while preserving the file', t => {
  const h = harness(t);
  h.render().onOpenSettings();
  assert.equal(h.render().settingsOpen, true);
  h.render(false);
  const reopened = h.render(true);
  assert.equal(reopened.settingsOpen, false);
  assert.equal(reopened.settingsPanel, undefined);
  assert.equal(reopened.activeTab.id, h.tab.id);
  assert.equal(h.tab.content, 'original preview');
  reopened.onOpenSettings();
  assert.equal(h.render().settingsOpen, true);
});

test('settings apply to the active file without blanking it and stale refresh cannot overwrite a newer result', async t => {
  const h = harness(t);
  h.render().onOpenSettings(); assert.equal(h.render().settingsOpen, true);
  h.preferences.revision = 1; h.render();
  assert.equal(h.tab.content, 'original preview'); assert.equal(h.tab.loading, false);
  assert.equal(h.render().updating, true);
  const old = h.pending.find(item => item.url.includes('/read?'));
  h.preferences.revision = 2; h.render();
  const latest = h.pending.filter(item => item.url.includes('/read?')).at(-1);
  assert.notEqual(old, latest); assert.equal(old.signal.aborted, true);
  latest.resolve(Response.json({ type: 'text', content: 'new range', language: 'txt', size: 9 }));
  await h.settle(); await h.settle();
  assert.equal(h.tab.content, 'new range'); assert.equal(h.render().updating, false);
  old.resolve(Response.json({ type: 'text', content: 'stale range', language: 'txt', size: 11 }));
  await h.settle(); assert.equal(h.tab.content, 'new range');
  h.escape(); assert.equal(h.render().settingsOpen, false); assert.equal(h.store.hideCount, 0);
});

test('a preview opened before preference bootstrap is refreshed when saved non-default settings arrive', async t => {
  const h = harness(t);
  h.preferences.loaded = false;
  h.render(); assert.equal(h.pending.length, 0);
  h.preferences.loaded = true; h.preferences.revision = 1;
  h.render();
  const refresh = h.pending.find(item => item.url.includes('/read?'));
  assert.ok(refresh); assert.equal(h.tab.content, 'original preview');
  refresh.resolve(Response.json({ type: 'text', content: 'saved preference preview', language: 'txt', size: 24 }));
  await h.settle(); await h.settle();
  assert.equal(h.tab.content, 'saved preference preview');
});

test('explicit refresh automatically loads a file outside project roots using its single-file grant', async t => {
  const h = harness(t);
  h.render().onRefresh(h.tab);
  h.pending[0].resolve(Response.json({ error: '项目外文件', code: 'PATH_NOT_ALLOWED', canForceAccess: true }, { status: 403 }));
  await h.settle();
  assert.equal(h.pending[1].url, '/api/filesystem/authorize-file');
  h.pending[1].resolve(Response.json({ ok: true, accessToken: 'temporary-file-token' }));
  await h.settle();
  assert.match(h.pending[2].url, /\/read\?.*accessToken=temporary-file-token/);
  h.pending[2].resolve(Response.json({ type: 'text', content: 'external preview', language: 'txt', size: 16 }));
  await h.settle();
  assert.equal(h.tab.content, 'external preview');
  assert.equal(h.tab.fileAccessToken, 'temporary-file-token');
  assert.equal(h.tab.loading, false);
  assert.match(h.pending[3].url, /\/metadata\?.*accessToken=temporary-file-token/);
});

test('closing a preview during authorization revokes the late grant without reading the file', async t => {
  const h = harness(t);
  h.render().onRefresh(h.tab);
  h.pending[0].resolve(Response.json({ error: '项目外文件', code: 'PATH_NOT_ALLOWED', canForceAccess: true }, { status: 403 }));
  await h.settle();
  const grant = h.pending[1];
  assert.equal(grant.url, '/api/filesystem/authorize-file');
  h.render().onCloseTab(h.tab);
  grant.resolve(Response.json({ ok: true, accessToken: 'late-file-token' }));
  await h.settle();
  assert.deepEqual(h.pending.slice(2).map(({ url }) => url), ['/api/filesystem/revoke-file']);
  assert.equal(h.store.rightPanelTabs.length, 0);
});

test('background settings refresh cannot acquire a new file grant', async t => {
  const h = harness(t);
  h.render();
  h.preferences.revision = 1;
  h.render();
  const read = h.pending.find(({ url }) => url.includes('/read?'));
  read.resolve(Response.json({ error: '项目外文件', code: 'PATH_NOT_ALLOWED', canForceAccess: true }, { status: 403 }));
  await h.settle();
  assert.equal(h.pending.some(({ url }) => url.endsWith('/authorize-file')), false);
  assert.equal(h.tab.fileAccessToken, undefined);
});

test('settings arriving during an explicit open wait for its grant instead of canceling it', async t => {
  const h = harness(t);
  h.render().onRefresh(h.tab);
  const firstRead = h.pending[0];
  h.preferences.revision = 1;
  h.render();
  assert.equal(firstRead.signal.aborted, false);
  assert.equal(h.pending.length, 1);
  firstRead.resolve(Response.json({ error: '项目外文件', code: 'PATH_NOT_ALLOWED', canForceAccess: true }, { status: 403 }));
  await h.settle();
  h.pending[1].resolve(Response.json({ ok: true, accessToken: 'temporary-file-token' }));
  await h.settle();
  h.pending[2].resolve(Response.json({ type: 'text', content: 'external preview', language: 'txt', size: 16 }));
  await h.settle();
  h.render();
  assert.match(h.pending.at(-1).url, /\/read\?.*accessToken=temporary-file-token/);
  assert.equal(h.pending.filter(({ url }) => url.endsWith('/authorize-file')).length, 1);
});

test('the actual panel prevents duplicate in-flight downloads and exposes failure without changing content', async t => {
  const h = harness(t);
  h.render().onDownload(h.tab);
  h.render().onDownload(h.tab);
  assert.equal(h.pending.length, 1);
  assert.equal(h.render().downloading, true);
  h.pending[0].resolve(Response.json({ error: '文件不存在' }, { status: 404 }));
  await h.settle();
  assert.equal(h.render().downloading, false);
  assert.equal(h.render().downloadError, undefined, 'operation failure must not be passed into the file content view');
  assert.equal(h.dialog().open, true);
  assert.equal(h.dialog().description.props.error.status, 404);
  assert.equal(h.dialog().subject.value, 'file.txt');
  h.escape();
  assert.equal(h.store.hideCount, 0, 'Escape for the operation dialog must not also hide the preview panel');
  h.dialog().onConfirm();
  h.render();
  assert.equal(h.dialog().open, false);
  assert.equal(h.tab.content, 'original preview');
  assert.deepEqual(h.saved, []);
});

for (const oldStatus of [200, 404]) test(`reopening the same tab cancels its old download (${oldStatus}) without clearing the replacement`, async t => {
  const h = harness(t);
  h.render().onDownload(h.tab);
  h.requests.begin(h.tab.id);
  assert.equal(h.pending[0].signal.aborted, true);
  h.render().onDownload(h.tab);
  assert.equal(h.pending.length, 2);
  h.pending[0].resolve(oldStatus === 200 ? new Response('old') : Response.json({ error: 'old failure' }, { status: 404 }));
  await h.settle();
  assert.deepEqual(h.saved, []);
  assert.equal(h.render().downloading, true);
  assert.equal(h.dialog().open, false);
  h.pending[1].resolve(new Response('new'));
  await h.settle();
  assert.deepEqual(h.saved, ['file.txt']);
  assert.equal(h.render().downloading, false);
});

test('closing a tab immediately aborts its request and prevents late saving', async t => {
  const h = harness(t);
  h.render().onDownload(h.tab);
  h.render().onCloseTab(h.tab);
  assert.equal(h.pending[0].signal.aborted, true);
  h.pending[0].resolve(new Response('late'));
  await h.settle();
  assert.deepEqual(h.saved, []);
});
