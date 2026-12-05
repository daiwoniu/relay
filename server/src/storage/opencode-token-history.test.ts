import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OnlineTokenHistory, queueOnlineTokenHistory } from '../system/online-codex-token-history.js';
import { CODEX_HISTORY_STAGE_SQL } from './native-codex-history.js';
import { migrateTokenConsumptionSchema, recordOpenCodeTurnConsumption, TOKEN_CONSUMPTION_SCHEMA_SQL, tokenConsumptionNeedsMigration } from './native-token-consumption.js';
import { readOpenCodeTokenHistory, reconcileOpenCodeTokenHistory } from './opencode-token-history.js';
import { fixture } from './storage-fixture.test-support.js';
import { StorageWorkerClient } from './worker-client.js';

test('OpenCode imports distinct steps in one turn and excludes cloned history from source sessions', async () => {
  const f = fixture(), source = path.join(f.directory, 'opencode-source.db');
  const observedAt = Date.parse('2026-09-18T08:00:00Z');
  const upstream = new DatabaseSync(source);
  upstream.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,time_created INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,time_created INTEGER,data TEXT);`);
  upstream.prepare('INSERT INTO session VALUES(?,?)').run('thread', observedAt - 1000);
  upstream.prepare('INSERT INTO session VALUES(?,?)').run('fork', observedAt - 500);
  const message = { role: 'assistant', parentID: 'prompt', providerID: 'provider', modelID: 'actual', time: { created: observedAt - 600 } };
  upstream.prepare('INSERT INTO message VALUES(?,?,?)').run('answer', 'thread', JSON.stringify(message));
  upstream.prepare('INSERT INTO message VALUES(?,?,?)').run('cloned-answer', 'fork', JSON.stringify(message));
  const part = { type: 'step-finish', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 }, total: 137 } };
  const add = upstream.prepare('INSERT INTO part VALUES(?,?,?,?,?)');
  add.run('step-a', 'thread', 'answer', observedAt, JSON.stringify(part));
  add.run('step-b', 'thread', 'answer', observedAt + 1, JSON.stringify(part));
  add.run('step-clone', 'fork', 'cloned-answer', observedAt + 2, JSON.stringify(part));
  upstream.close();

  // The migration starts with the table shape from the live Codex/ZCode deployment.
  f.mutate(TOKEN_CONSUMPTION_SCHEMA_SQL.replace(", 'opencode_step', 'codebuddy_step'", '').replace(", 'opencode_db', 'codebuddy_log'", ''));
  f.mutate(CODEX_HISTORY_STAGE_SQL);
  f.mutate(`UPDATE sessions SET engine='opencode';
    INSERT INTO ai_token_consumption(engine,engine_session_id,engine_turn_id,source,counter,session_id,attempt_id,project_id,observed_at,input_tokens,output_tokens,total_tokens,ingest_origin)
    VALUES('codex','legacy','turn','codex_request',12,'session','live','project',${observedAt},10,2,12,'codex_rollout');`);
  const writer = new DatabaseSync(f.filename);
  try {
    assert.equal(tokenConsumptionNeedsMigration(writer), true);
    writer.exec('BEGIN');
    migrateTokenConsumptionSchema(writer);
    writer.exec('COMMIT');
    assert.equal(tokenConsumptionNeedsMigration(writer), false);
  } finally { writer.close(); }
  const since = new Date('2026-09-18T00:00:00Z'), until = new Date('2026-09-19T00:00:00Z');
  const scan = await readOpenCodeTokenHistory(source, since, until);
  assert.equal(scan.requests.length, 2);
  assert.equal(scan.duplicate, 1);
  const readOnly = new DatabaseSync(f.filename, { readOnly: true });
  try { assert.equal(reconcileOpenCodeTokenHistory(readOnly, scan.requests).tokens, 274); }
  finally { readOnly.close(); }
  const port = await StorageWorkerClient.open({ filename: f.filename, storeId: 'store', generation: 1, initialize: true });
  const history = new OnlineTokenHistory({ database: f.filename, codexHome: f.directory, openCodeDatabase: source, port,
    storeId: 'store', generation: 1, assertExclusiveWriter: async () => {}, diagnostic: assert.fail });
  try {
    await queueOnlineTokenHistory(f.filename, 'store', since, until, 'opencode');
    await history.poll();
    const resultPath = `${f.filename}.codex-history.result.json`;
    const result = JSON.parse(await fs.readFile(resultPath, 'utf8'));
    assert.equal(result.engine, 'opencode');
    assert.equal(result.state, 'committed');
    assert.equal(result.summary.insertable, 2);
    assert.equal(f.scalar("SELECT sum(total_tokens) FROM ai_token_consumption WHERE ingest_origin='opencode_db'"), 274);
    assert.equal(f.scalar("SELECT count(*) FROM ai_token_consumption WHERE engine_turn_id='prompt' AND input_tokens=112 AND output_tokens=25 AND reasoning_output_tokens=5"), 2);
    assert.equal(f.scalar("SELECT total_tokens FROM ai_token_consumption WHERE ingest_origin='codex_rollout'"), 12);
    await queueOnlineTokenHistory(f.filename, 'store', since, until, 'opencode');
    await history.poll();
    const repeated = JSON.parse(await fs.readFile(resultPath, 'utf8'));
    assert.equal(repeated.summary.insertable, 0);
    assert.equal(repeated.summary.alreadyRecorded, 2);
  } finally {
    await history.close();
    await port.close();
    f.cleanup();
  }
});

test('OpenCode live ledger uses the original step identities and the active Relay attempt', () => {
  const f = fixture();
  f.mutate(TOKEN_CONSUMPTION_SCHEMA_SQL);
  f.mutate("UPDATE sessions SET engine='opencode',active_attempt_id='live-attempt'");
  const db = new DatabaseSync(f.filename);
  const step = { engine:'opencode' as const, sessionId:'thread', stepId:'original', turnId:'prompt',
    observedAt: Date.parse('2026-09-18T08:00:00Z'), model:'actual', provider:'provider',
    input:100, output:20, reasoning:5, cacheRead:10, cacheWrite:2 };
  try {
    db.exec('BEGIN');
    recordOpenCodeTurnConsumption(db, 'session', 'stale-attempt', [step]);
    assert.equal(reconcileOpenCodeTokenHistory(db, [step]).insertable, 1);
    recordOpenCodeTurnConsumption(db, 'session', 'live-attempt', [step, { ...step, stepId:'second' }]);
    recordOpenCodeTurnConsumption(db, 'session', 'live-attempt', [step]);
    assert.equal(reconcileOpenCodeTokenHistory(db, [step], true).alreadyRecorded, 1);
    db.exec('COMMIT');
    assert.equal(f.scalar("SELECT count(*) FROM ai_token_consumption WHERE engine='opencode' AND source='opencode_step' AND ingest_origin='live' AND attempt_id='live-attempt' AND input_tokens=112 AND output_tokens=25 AND total_tokens=137"), 2);
  } finally {
    db.close();
    f.cleanup();
  }
});
