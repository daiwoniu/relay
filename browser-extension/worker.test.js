import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { operatePage } from './page.js';

test('session expiry needs a visible login control before asking for a handoff', () => {
  class Anchor {
    href = 'https://example.org/login';
    innerText = '重新登录';
    tagName = 'A';
    getAttribute() { return null; }
    getClientRects() { return [{}]; }
  }
  const anchor = new Anchor();
  let loginVisible = false;
  Object.assign(globalThis, {
    location: { origin: 'https://example.org', pathname: '/' }, HTMLElement: Anchor, HTMLAnchorElement: Anchor,
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      title: '看板', body: { innerText: '会话读取失败，请重新登录' },
      querySelectorAll: selector => loginVisible && selector.startsWith('a[') ? [anchor] : [],
      getElementById: () => null,
    },
  });
  try {
    const snapshot = () => operatePage({ action: 'snapshot', origin: 'https://example.org' });
    assert.equal(snapshot().blocker, null);
    loginVisible = true;
    assert.equal(snapshot().blocker, 'sign_in');
    assert.equal(snapshot().text, '页面需要人工登录或验证。');
  } finally {
    for (const key of ['location', 'HTMLElement', 'HTMLAnchorElement', 'getComputedStyle', 'document', '__relayEdgeControls']) delete globalThis[key];
  }
});

test('link approval is invalidated if its destination changes and valid links use task navigation', () => {
  class Anchor {
    href = 'https://example.org/reports';
    innerText = '报表';
    tagName = 'A';
    getAttribute() { return null; }
    getClientRects() { return [{}]; }
  }
  const anchor = new Anchor();
  Object.assign(globalThis, {
    location: { origin: 'https://example.org', pathname: '/' }, HTMLElement: Anchor, HTMLAnchorElement: Anchor,
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      title: '看板', body: { innerText: '' },
      querySelectorAll: selector => selector.startsWith('a[') ? [anchor] : [],
      getElementById: () => null,
    },
  });
  try {
    const run = (action, control) => operatePage({ action, control, origin: 'https://example.org' });
    run('snapshot');
    assert.equal(run('describe', 1), '报表');
    anchor.href = 'https://example.org/different';
    assert.equal(run('click', 1), undefined);
    run('snapshot');
    assert.deepEqual(run('click', 2), { navigate: 'https://example.org/different' });
  } finally {
    for (const key of ['location', 'HTMLElement', 'HTMLAnchorElement', 'getComputedStyle', 'document', '__relayEdgeControls']) delete globalThis[key];
  }
});

test('opens one background window and resumes its original tab after takeover', async () => {
  const created = [];
  const visited = [];
  const removed = [];
  const rules = [];
  const reads = [];
  const session = {};
  const listener = { addListener() {} };
  const oldWebSocket = globalThis.WebSocket;
  let browserSocket;
  let reply;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { browserSocket = this; }
    send(raw) { reply?.(JSON.parse(raw)); }
  };
  globalThis.chrome = {
    alarms: { onAlarm: listener, create() {} },
    storage: {
      onChanged: listener,
      local: { get: async () => ({ key: '1'.repeat(64) }), setAccessLevel: async () => {} },
      session: { get: async () => session, set: async value => Object.assign(session, value) },
    },
    runtime: { onMessage: listener },
    windows: { create: async options => { created.push(options); return { id: 2, tabs: [{ id: 3 }] }; } },
    tabs: {
      onRemoved: listener,
      update: async (id, options) => visited.push([id, options.url]),
      get: async () => ({ status: 'complete' }),
      remove: async id => removed.push(id),
    },
    declarativeNetRequest: {
      getSessionRules: async () => [],
      updateSessionRules: async options => rules.push(options),
    },
    scripting: {
      executeScript: async ({ target, args }) => {
        reads.push(target.tabId);
        if (args[0].action === 'click') return [{ result: { navigate: 'https://example.org/reports' } }];
        return [{ result: { title: 'Title', text: 'Page', blocker: null } }];
      },
    },
  };
  try {
    await import('./worker.js');
    await setImmediate();
    browserSocket.onmessage({ data: '{"ready":true}' });
    const command = (action, extra = {}) => new Promise(resolve => {
      reply = resolve;
      browserSocket.onmessage({ data: JSON.stringify({ id: action, task: 'one', action, expiresAt: Date.now() + 5000, ...extra }) });
    });
    assert.equal((await command('open', { url: 'https://example.org/' })).ok, true);
    assert.equal((await command('snapshot')).page.text, 'Page');
    assert.equal((await command('click', { control: 1, expiresAt: 0 })).ok, false);
    assert.equal((await command('takeover')).ok, true);
    assert.equal((await command('snapshot')).ok, false);
    assert.equal((await command('resume')).ok, true);
    assert.equal((await command('snapshot')).page.text, 'Page');
    assert.equal((await command('click', { control: 1 })).page.text, 'Page');
    assert.equal((await command('close')).ok, true);
    assert.deepEqual(created, [{ url: 'about:blank', focused: false, incognito: false, type: 'normal' }]);
    assert.deepEqual(visited, [[3, 'https://example.org/'], [3, 'https://example.org/reports']]);
    assert.deepEqual(reads, [3, 3, 3, 3]);
    assert.deepEqual(removed, [3]);
    assert.deepEqual(rules.map(change => change.addRules.map(rule => rule.condition.tabIds)), [[[3], [3]], [], [[3], [3]], []]);
    assert.deepEqual(session.tasks, []);
  } finally {
    delete globalThis.chrome;
    globalThis.WebSocket = oldWebSocket;
  }
});
