import assert from 'node:assert/strict';
import test from 'node:test';
import { browserTargetsFromUserMessage, parseBrowserTarget, resolveBrowserConnect } from './proxy.js';
import { findBrowserSite } from './sites.js';

test('browser targets come from the current user message and use public HTTPS address syntax', () => {
  assert.deepEqual(browserTargetsFromUserMessage('帮我读 [文档](https://www.example.org/help?section=1) 或 https://example.com/，另见 https://example.com/'),
    ['https://www.example.org/help?section=1', 'https://example.com/']);
  assert.deepEqual(browserTargetsFromUserMessage('打开微信公众平台让我操作'), ['https://mp.weixin.qq.com/']);
  assert.deepEqual(browserTargetsFromUserMessage('读文档'), []);
  for (const url of ['http://example.org/', 'https://example.org:444/', 'https://user@example.org/', 'https://localhost/',
    'https://127.1/', 'https://[::ffff:7f00:1]/', 'https://relay.internal/', 'file:///C:/Temp/example']) {
    assert.equal(parseBrowserTarget(url), null, url);
  }
});

test('the site adapter keeps its own login profile and only matches the registered origin', () => {
  const site = findBrowserSite('https://mp.weixin.qq.com');
  assert.equal(site?.profile?.directory, 'wechat-desktop-profile');
  assert.equal(site?.profile?.allowsNavigation(new URL('https://open.weixin.qq.com/connect/qrconnect')), true);
  assert.equal(site?.profile?.allowsNavigation(new URL('https://weixin.qq.com.example.com/')), false);
  assert.equal(findBrowserSite('https://mp.weixin.qq.com.example.com'), undefined);
  assert.equal(findBrowserSite('https://example.com'), undefined);
});

test('the CONNECT proxy rejects private destinations and pins a validated public address', async () => {
  await assert.rejects(resolveBrowserConnect('example.org:443', async () => { throw new Error('DNS failure'); }), /DNS failure/);
  assert.equal(await resolveBrowserConnect('example.org:443', async () => [
    { address: '93.184.216.34', family: 4 }, { address: '192.168.4.5', family: 4 },
  ]), null);
  assert.equal(await resolveBrowserConnect('[::1]:443', async () => assert.fail('loopback must not be resolved')), null);
  assert.equal(await resolveBrowserConnect('198.18.1.65:443', async () => assert.fail('TUN literals must not be resolved')), null);
  assert.equal(await resolveBrowserConnect('example.org:3000', async () => assert.fail('only standard HTTPS is allowed')), null);
  assert.deepEqual(await resolveBrowserConnect('example.org:443', async () => [{ address: '93.184.216.34', family: 4 }]),
    { address: '93.184.216.34', family: 4 });
  assert.deepEqual(await resolveBrowserConnect('example.org:443', async () => [{ address: '198.18.1.65', family: 4 }]),
    { address: '198.18.1.65', family: 4 });
});
