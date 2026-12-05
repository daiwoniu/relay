import assert from 'node:assert/strict';
import test from 'node:test';
import { browserHandoffGuidance, browserManualHandoffRequested, detectBrowserBlocker } from './handoff-guidance.js';

const page = { labels: [], authPath: false, password: false, username: false, qr: false, qrAreaText: '', verificationControl: false };

test('an HTTP error, a login-looking path, and incidental page language are not reasons to hand off', () => {
  assert.equal(detectBrowserBlocker({ ...page, labels: ['Forbidden'] }), null);
  assert.equal(detectBrowserBlocker({ ...page, authPath: true, labels: ['登录'] }), null);
  assert.equal(detectBrowserBlocker({ ...page, labels: ['扫码登录指南'], qr: true, qrAreaText: '关注我们的公众号' }), null);
  assert.equal(detectBrowserBlocker({ ...page, labels: ['Checking your browser'] }), null);
  assert.equal(detectBrowserBlocker({ ...page, labels: ['联系支持'], verificationControl: true }), null);
});

test('visible login and verification controls produce an actionable reason', () => {
  assert.equal(detectBrowserBlocker({ ...page, labels: ['登录'], password: true }), 'sign_in');
  assert.equal(detectBrowserBlocker({ ...page, labels: ['Sign in to your account'], username: true }), 'sign_in');
  assert.equal(detectBrowserBlocker({ ...page, authPath: true, password: true }), 'sign_in');
  assert.equal(detectBrowserBlocker({ ...page, qr: true, qrAreaText: '请使用微信扫描二维码登录' }), 'qr_login');
  assert.equal(detectBrowserBlocker({ ...page, qr: true, siteLoginQr: true }), 'qr_login');
  assert.equal(detectBrowserBlocker({ ...page, labels: ['安全验证'], verificationControl: true }), 'security_check');
  assert.match(browserHandoffGuidance('qr_login', 'mp.weixin.qq.com').message, /mp\.weixin\.qq\.com.*扫描页面上的登录二维码.*「继续」/);
  assert.equal(browserHandoffGuidance('security_check', 'example.com').title, '请完成安全验证');
});

test('an explicit handoff differs from conditional or negated requests', () => {
  assert.equal(browserManualHandoffRequested('用 Relay 打开微信公众平台，让我接手一次。'), true);
  assert.equal(browserManualHandoffRequested('请读取后台首页，只有需要扫码时才让我接手。'), false);
  assert.equal(browserManualHandoffRequested('不要让我接手，尽量自己读取。'), false);
  assert.equal(browserManualHandoffRequested('用 Relay 打开微信公众平台。'), false);
});
