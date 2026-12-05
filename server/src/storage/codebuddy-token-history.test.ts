import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OnlineTokenHistory, queueOnlineTokenHistory } from '../system/online-codex-token-history.js';
import { readCodeBuddyTokenHistory } from './codebuddy-token-history.js';
import { CODEX_HISTORY_STAGE_SQL } from './native-codex-history.js';
import { migrateTokenConsumptionSchema, TOKEN_CONSUMPTION_SCHEMA_SQL } from './native-token-consumption.js';
import { fixture } from './storage-fixture.test-support.js';
import { StorageWorkerClient } from './worker-client.js';

test('CodeBuddy imports model steps, keeping cache and reasoning as subsets and leaving unsupported totals out', async () => {
  const f = fixture();
  const timestamp = Date.parse('2026-12-03T08:00:00Z');
  const root = path.join(f.directory, 'projects');
  const filename = path.join(root, 'sample.jsonl');
  const step = (seq: number, type = 'function_call', sessionId = 'thread') => ({
    type, role: 'assistant', sessionId, timestamp: timestamp + seq,
    providerData: { model: 'actual', conversationRequestId: 'prompt', stepSeq: seq, rawUsage: { cached_tokens: 0 },
      usage: { requests: 1, inputTokens: 100, outputTokens: 25, totalTokens: 125,
        inputTokensDetails: [{ cached_tokens: 90 }], outputTokensDetails: [{ reasoning_tokens: 5 }] } },
  });
  const aggregate = step(3);
  aggregate.providerData.usage.requests = 2;
  const firstProjection = step(1);
  firstProjection.providerData.usage.inputTokensDetails = [];
  firstProjection.providerData.usage.outputTokensDetails = [];
  await fs.mkdir(root);
  await fs.writeFile(filename, [firstProjection, step(1, 'message'), step(2), aggregate, step(4, 'message', 'unbound')].map(row => JSON.stringify(row)).join('\n'));
  f.mutate(TOKEN_CONSUMPTION_SCHEMA_SQL.replace(", 'codebuddy_step'", '').replace(", 'codebuddy_log'", ''));
  f.mutate(CODEX_HISTORY_STAGE_SQL);
  f.mutate(`UPDATE sessions SET engine='codebuddy';
    INSERT INTO ai_token_consumption(engine,engine_session_id,engine_turn_id,source,counter,session_id,attempt_id,project_id,observed_at,input_tokens,output_tokens,total_tokens,ingest_origin)
    VALUES('opencode','legacy','turn','opencode_step',1,'session','open','project',${timestamp},10,2,12,'opencode_db');`);
  const migration = new DatabaseSync(f.filename);
  try { migration.exec('BEGIN'); migrateTokenConsumptionSchema(migration); migration.exec('COMMIT'); }
  finally { migration.close(); }
  const since = new Date('2026-12-03T00:00:00Z'), until = new Date('2026-12-04T00:00:00Z');
  const preview = await readCodeBuddyTokenHistory(f.directory, since, until);
  assert.equal(preview.requests.length, 3);
  assert.equal(preview.duplicate, 1);
  assert.equal(preview.unclassified, 1);

  const port = await StorageWorkerClient.open({ filename: f.filename, storeId: 'store', generation: 1, initialize: true });
  const online = new OnlineTokenHistory({ database: f.filename, codexHome: f.directory, codeBuddyHome: f.directory,
    port, storeId: 'store', generation: 1, assertExclusiveWriter: async () => {}, diagnostic: assert.fail });
  try {
    const result = async () => JSON.parse(await fs.readFile(`${f.filename}.codex-history.result.json`, 'utf8'));
    await queueOnlineTokenHistory(f.filename, 'store', since, until, 'codebuddy');
    await online.poll();
    const first = await result();
    assert.equal(first.state, 'committed');
    assert.equal(first.summary.insertable, 2);
    assert.equal(first.summary.noUniqueSession, 1);
    assert.equal(first.summary.tokens, 250);
    assert.equal(f.scalar(`SELECT count(*) FROM ai_token_consumption WHERE ingest_origin='codebuddy_log'
      AND engine_turn_id='prompt' AND cached_input_tokens=90 AND cache_write_input_tokens IS NULL AND reasoning_output_tokens=5 AND model='actual'`), 2);
    assert.equal(f.scalar("SELECT total_tokens FROM ai_token_consumption WHERE ingest_origin='opencode_db'"), 12);
    await queueOnlineTokenHistory(f.filename, 'store', since, until, 'codebuddy');
    await online.poll();
    assert.equal((await result()).summary.alreadyRecorded, 2);
    await fs.writeFile(filename, JSON.stringify(firstProjection));
    await queueOnlineTokenHistory(f.filename, 'store', since, until, 'codebuddy');
    await online.poll();
    assert.equal((await result()).summary.alreadyRecorded, 1);
    assert.equal(f.scalar("SELECT count(*) FROM ai_token_consumption WHERE ingest_origin='codebuddy_log' AND cached_input_tokens=90"), 2);

    const conflict = step(1);
    conflict.providerData.usage.inputTokens++;
    conflict.providerData.usage.totalTokens++;
    await fs.appendFile(filename, `\n${JSON.stringify(conflict)}\n`);
    await assert.rejects(readCodeBuddyTokenHistory(f.directory, since, until), /CONFLICTING_REQUEST/);
  } finally {
    await online.close();
    await port.close();
    f.cleanup();
  }
});
