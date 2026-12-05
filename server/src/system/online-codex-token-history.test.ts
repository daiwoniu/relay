import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { OnlineTokenHistory, queueOnlineTokenHistory } from './online-codex-token-history.js';
import { CODEX_HISTORY_STAGE_SQL } from '../storage/native-codex-history.js';
import { TOKEN_CONSUMPTION_SCHEMA_SQL } from '../storage/native-token-consumption.js';
import { fixture, markRead } from '../storage/storage-fixture.test-support.js';
import { StorageWorkerClient } from '../storage/worker-client.js';
import { randomUUID } from 'node:crypto';

test('a running Native worker imports queued history in pages and deduplicates live requests', async () => {
  const f = fixture();
  f.mutate(TOKEN_CONSUMPTION_SCHEMA_SQL);
  f.mutate(CODEX_HISTORY_STAGE_SQL);
  const observedAt = Date.parse('2026-11-05T08:00:00Z');
  f.mutate(`INSERT INTO ai_token_consumption(engine,engine_session_id,engine_turn_id,source,counter,session_id,attempt_id,project_id,observed_at,input_tokens,output_tokens,total_tokens)
    VALUES('codex','thread','turn','codex_request',12,'session','live','project',${observedAt},10,2,12)`);
  const port = await StorageWorkerClient.open({ filename: f.filename, storeId: 'store', generation: 1, initialize: true });
  const history = new OnlineTokenHistory({ database: f.filename, codexHome: f.directory, port, storeId: 'store', generation: 1,
    assertExclusiveWriter: async () => {}, diagnostic: assert.fail });
  const since = new Date('2026-11-05T00:00:00Z'), until = new Date('2026-11-06T00:00:00Z');
  try {
    await fs.mkdir(path.join(f.directory, 'sessions'));
    const stamp = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: new Date(observedAt).toISOString() });
    const rolloutPath = path.join(f.directory, 'sessions', 'test.jsonl');
    await fs.writeFile(rolloutPath, [
      stamp('session_meta', { id: 'thread', originator: 'relay', model_provider: 'openai' }),
      stamp('event_msg', { type: 'task_started', turn_id: 'turn' }),
      stamp('turn_context', { turn_id: 'turn', model: 'verified', effort: 'low' }),
      ...Array.from({ length: 257 }, (_, index) => stamp('event_msg', { type: 'token_count', info: {
        last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        total_token_usage: { total_tokens: (index + 1) * 12 },
      } })),
    ].join('\n'));
    const queued = await queueOnlineTokenHistory(f.filename, 'store', since, until);
    const marker = await fs.readFile(queued.filename);
    await assert.rejects(queueOnlineTokenHistory(f.filename, 'store', since, until), { code: /^(EEXIST|ENOTEMPTY|EPERM)$/ });
    await Promise.all([history.poll(), history.poll(), port.execute(markRead())]);
    const resultPath = `${f.filename}.codex-history.result.json`;
    const first = JSON.parse(await fs.readFile(resultPath, 'utf8'));
    assert.equal(first.state, 'committed');
    assert.equal(first.summary.insertable, 256);
    assert.equal(first.summary.alreadyRecorded, 1);
    assert.equal(f.scalar('SELECT count(*) FROM ai_token_consumption'), 257);
    assert.equal(f.scalar('SELECT count(*) FROM codex_history_stage'), 0);

    // Simulate a crash after SQLite committed but before the result file was published.
    await fs.unlink(resultPath);
    await fs.mkdir(path.dirname(queued.filename));
    await fs.writeFile(queued.filename, marker);
    await history.poll();
    const recovered = JSON.parse(await fs.readFile(resultPath, 'utf8'));
    assert.equal(recovered.summary.insertable, 256);
    assert.equal(f.scalar('SELECT count(*) FROM ai_token_consumption'), 257);
    await queueOnlineTokenHistory(f.filename, 'store', since, until);
    await history.poll();
    const repeated = JSON.parse(await fs.readFile(resultPath, 'utf8'));
    assert.equal(repeated.summary.insertable, 0);
    assert.equal(repeated.summary.alreadyRecorded, 257);

    const jobId = randomUUID();
    const counters = { source: 'codex_request' as const, turnId: 'turn', inputTokens: 9, outputTokens: 3, totalTokens: 12 };
    const entries = [5000, 12].map(threadTotal => ({ threadId: 'thread', observedAt, model: null, effort: null,
      usage: { ...counters, threadTotal } }));
    const stage = { ...markRead(randomUUID()), command: { name: 'usage.stageCodexHistory' as const,
      input: { jobId, index: 0, requests: entries } } };
    await assert.rejects(port.execute(stage), { code: 'FORBIDDEN' });
    await fs.writeFile(rolloutPath, [
      stamp('session_meta', { id: 'thread', originator: 'relay', model_provider: 'openai' }),
      stamp('event_msg', { type: 'task_started', turn_id: 'turn' }),
      ...entries.map(entry => stamp('event_msg', { type: 'token_count', info: {
        last_token_usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
        total_token_usage: { total_tokens: entry.usage.threadTotal },
      } })),
    ].join('\n'));
    await queueOnlineTokenHistory(f.filename, 'store', since, until);
    await history.poll();
    assert.equal(JSON.parse(await fs.readFile(resultPath, 'utf8')).state, 'rejected');
    assert.equal(f.scalar('SELECT count(*) FROM ai_token_consumption'), 257, 'a late conflicting observation rolls back earlier inserts');
  } finally {
    await history.close();
    await port.close();
    f.cleanup();
  }
});
