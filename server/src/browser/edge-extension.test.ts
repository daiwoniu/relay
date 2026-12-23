import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket from 'ws';
import { edgeExtensionConnected, EdgeTaskWindow, startEdgeExtensionBridge } from './edge-extension.js';

test('only a paired extension receives commands and one window survives handoff until abort', async () => {
  const key = 'a'.repeat(64);
  const bridge = await startEdgeExtensionBridge(key, 'owner', 0);
  const url = `ws://127.0.0.1:${bridge.port}/relay-edge`;
  const origin = `chrome-extension://${'b'.repeat(32)}`;
  try {
    const website = new WebSocket(url, { origin: 'https://example.com' });
    await once(website, 'error');
    const wrong = new WebSocket(url, { origin });
    await once(wrong, 'open');
    wrong.send('b'.repeat(64));
    assert.equal((await once(wrong, 'close'))[0], 1008);
    assert.equal(edgeExtensionConnected('owner'), false);

    const extension = new WebSocket(url, { origin });
    await once(extension, 'open');
    const ready = once(extension, 'message');
    extension.send(key);
    assert.deepEqual(JSON.parse(String((await ready)[0])), { ready: true });
    const commands: { id: string; action: string; task: string; url?: string; manual?: boolean }[] = [];
    let confirmClose!: () => void;
    const closed = new Promise<void>(resolve => { confirmClose = resolve; });
    extension.on('message', raw => {
      const command = JSON.parse(String(raw));
      commands.push(command);
      extension.send(JSON.stringify({
        id: command.id, ok: true,
        ...(command.action === 'snapshot' ? { page: {
          title: '看板', text: '可见内容', blocker: commands.length === 2 ? 'sign_in' : null,
        } } : {}),
      }));
      if (command.action === 'close') confirmClose();
    });
    const controller = new AbortController();
    assert.equal(edgeExtensionConnected('other-admin'), false);
    const unrelated = new EdgeTaskWindow(new URL('https://1.1.1.1/dashboard'), controller.signal, 'other-admin');
    assert.equal(await unrelated.read(), undefined);
    unrelated.close();
    const task = new EdgeTaskWindow(new URL('https://1.1.1.1/dashboard'), controller.signal, 'owner');
    assert.deepEqual(await task.read(), { title: '看板', text: '可见内容', blocker: 'sign_in' });
    assert.deepEqual(await task.handoff(async () => true), {
      status: 'read', page: { title: '看板', text: '可见内容', blocker: null },
    });
    controller.abort();
    await closed;
    assert.equal(await task.read(), undefined);
    assert.deepEqual(commands.map(command => command.action), ['open', 'snapshot', 'takeover', 'resume', 'snapshot', 'close']);
    assert.equal(new Set(commands.map(command => command.task)).size, 1);
    assert.equal(commands[0]?.url, 'https://1.1.1.1/dashboard');

    const manual = new EdgeTaskWindow(new URL('https://1.1.1.1/dashboard'), new AbortController().signal, 'owner');
    assert.deepEqual(await manual.handoff(signal => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
      const current = commands.at(-1);
      extension.send(JSON.stringify({ closed: current?.task }));
    })), { status: 'cancelled' });
    assert.equal(commands[6]?.manual, true);
    assert.equal(commands[7]?.action, 'takeover');
    assert.equal(await manual.read(), undefined);
  } finally { await bridge.close(); }
});
