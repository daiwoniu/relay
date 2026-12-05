import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { browserReadResult, trackMainDocumentStatus } from './edge.js';

test('a newer main-document status replaces the opening status after a handoff', () => {
  const events = new EventEmitter();
  const main = {};
  const child = {};
  const page = { mainFrame: () => main, on: events.on.bind(events) } as unknown as Page;
  const currentStatus = trackMainDocumentStatus(page);
  const response = (status: number, frame: object, resourceType = 'document') => events.emit('response', {
    status: () => status,
    request: () => ({ frame: () => frame, isNavigationRequest: () => resourceType === 'document', resourceType: () => resourceType }),
  });
  const body = { title: 'Page', text: 'Visible body', blocker: null };

  response(200, main);
  response(403, child);
  response(403, main, 'fetch');
  response(302, main);
  assert.equal(browserReadResult(body, currentStatus(), true).status, 'read');
  response(403, main);
  assert.equal(browserReadResult(body, currentStatus(), true).status, 'access_blocked');
  response(200, main);
  assert.equal(browserReadResult(body, currentStatus(), true).status, 'read');
});

test('only concrete authentication evidence changes a read failure into a handoff reason', () => {
  const body = { title: 'Page', text: 'Visible body', blocker: null };
  assert.equal(browserReadResult(body, 403, true).status, 'access_blocked');
  assert.equal(browserReadResult(body, 500, false).status, 'unavailable');
  assert.deepEqual(browserReadResult({ ...body, blocker: 'qr_login' }, 403, true), { status: 'sign_in_required', reason: 'qr_login' });
  assert.equal(browserReadResult(null, 200, true).status, 'page_changed');
});
