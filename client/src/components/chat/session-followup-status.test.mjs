import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('等待引擎名额时仍能补充消息，取消回合保留独立入口', async () => {
  const [input, submit] = await Promise.all([
    readFile(new URL('./ChatInput.tsx', import.meta.url), 'utf8'),
    readFile(new URL('./ChatInputSubmitControl.tsx', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(input, /\|\| isStreaming \|\| isQueued \|\| isSubmitting/);
  assert.match(submit, /if \(isQueued\)[\s\S]*\{sendControl\}/);
});

test('后续消息展示只使用服务端状态', async () => {
  const [view, hook, status] = await Promise.all([
    readFile(new URL('./ChatView.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../hooks/useRelayWebSocket.ts', import.meta.url), 'utf8'),
    readFile(new URL('./SessionFollowupStatus.tsx', import.meta.url), 'utf8'),
  ]);
  assert.match(hook, /session_followup_snapshot/);
  assert.match(hook, /session_followup_updated/);
  assert.match(view, /<SessionFollowupStatus/);
  assert.match(view, /if \(!isRunningFollowup\) addMessage\(targetSessionId/);
  assert.match(view, /hasBlockingFollowups\(followupsBySession\[targetSessionId\]\)/);
  assert.match(hook, /hasBlockingFollowups\(useSessionFollowupStore\.getState\(\)\.bySession\[sessionId\]\)/);
  assert.match(status, /followups\.filter\(isPendingFollowup\)/);
  assert.match(status, /followupStatusLabels\[first\.state\]/);
  assert.equal(status.match(/>继续发送<\/button>/g)?.length, 1);
  assert.match(status, /canCancelFollowup\(item\.state\)/);
  assert.match(status, /aria-label=\{item\.state === 'uncertain' \? '核对后移除此消息' : '移除此待发消息'\}/);
  assert.match(status, /onCancel\(item\.id\)/);
  assert.doesNotMatch(status, />取消排队<|>核对后取消此消息</);
});
